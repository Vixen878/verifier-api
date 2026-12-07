import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { request, type OutgoingHttpHeaders } from 'node:http';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import test, { type TestContext } from 'node:test';
import express, { type RequestHandler } from 'express';
import * as secretComparison from '../utils/safeEqual';
import {
  BILLING_PAYMENT_OPERATION,
  INTERNAL_OPERATION_HEADER,
  isTrustedBillingPaymentVerification,
} from '../utils/trustedInternalOperation';

const adminSecret = 'test-admin-credential';
const dashboardSecret = 'test-dashboard-credential';
const apiKey = 'test-api-key';
const workspace = { id: 'test-workspace' };
const keyRecord = { id: 'test-key-id', workspace };
const keyHash = createHash('sha256').update(apiKey).digest('hex');

// Seed the same Prisma singleton the routes use, without opening a database connection.
const prisma = {
  $on() {},
  workspace: {
    findUnique: async ({ where }: { where: { id: string } }) => where.id === workspace.id ? workspace : null,
  },
  apiKey: {
    findUnique: async ({ where }: { where: { id: string; isActive: boolean } }) =>
      where.id === keyRecord.id && where.isActive ? keyRecord : null,
    findFirst: async ({ where }: { where: { OR: Array<{ keyHash?: string }> } }) =>
      where.OR.some(condition => condition.keyHash === keyHash) ? keyRecord : null,
    update: async () => keyRecord,
  },
  planPricingConfig: {
    findUnique: async () => null,
  },
  usageLog: {
    create: async () => undefined,
  },
};
const previousPrisma = global.prisma;
global.prisma = prisma as unknown as typeof global.prisma;
test.after(() => { global.prisma = previousPrisma; });

async function startAuthApp(t: TestContext, admin: string | undefined, dashboard: string | undefined) {
  const updateKey = t.mock.method(prisma.apiKey, 'update');
  const readBillingConfig = t.mock.method(prisma.planPricingConfig, 'findUnique');

  function setSecret(name: string, value: string | undefined) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  const authModule = require.resolve('../middleware/apiKeyAuth');
  const adminModule = require.resolve('../routes/adminRoute');
  const previousAdmin = process.env.ADMIN_SECRET;
  const previousDashboard = process.env.DASHBOARD_SECRET;
  setSecret('ADMIN_SECRET', admin);
  setSecret('DASHBOARD_SECRET', dashboard);
  t.after(() => {
    setSecret('ADMIN_SECRET', previousAdmin);
    setSecret('DASHBOARD_SECRET', previousDashboard);
    delete require.cache[authModule];
    delete require.cache[adminModule];
  });
  const { apiKeyAuth } = require(authModule) as typeof import('../middleware/apiKeyAuth');
  const { default: adminRouter } = require(adminModule) as typeof import('../routes/adminRoute');
  const { requestLogger } = await import('../middleware/requestLogger');

  const app = express();
  app.use(requestLogger);
  app.use('/admin', adminRouter);
  app.use(apiKeyAuth as RequestHandler);
  // Return the auth decision without making a verification or charging credits.
  const showAuth: RequestHandler = (req, res) => {
    const authenticated = req as typeof req & {
      workspaceContext?: { workspace: { id: string } };
      apiKeyData?: { id: string } | null;
      publicVerify?: boolean;
    };
    res.json({
      workspaceId: authenticated.workspaceContext?.workspace.id,
      apiKeyId: authenticated.apiKeyData?.id,
      publicVerify: authenticated.publicVerify === true,
      trustedBilling: isTrustedBillingPaymentVerification(req),
    });
  };
  app.all('/verify', showAuth);
  app.get('/verify-cbe', showAuth);
  const server = app.listen(0, '127.0.0.1');
  t.after(() => new Promise<void>((resolve, reject) => {
    server.close(error => error ? reject(error) : resolve());
  }));
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;

  function send(path: string, headers?: OutgoingHttpHeaders, method = 'GET') {
    return new Promise<{ status: number | undefined; body: Record<string, unknown> }>((resolve, reject) => {
      const req = request({ host: '127.0.0.1', port, path, method, headers, signal: AbortSignal.timeout(5000) }, res => {
        res.setEncoding('utf8');
        let body = '';
        res.on('data', chunk => { body += chunk; });
        res.on('end', () => {
          try {
            resolve({ status: res.statusCode, body: JSON.parse(body) });
          } catch (error) {
            reject(error);
          }
        });
        res.on('error', reject);
      });
      req.on('error', reject);
      req.end();
    });
  }

  return { send, readBillingConfig, updateKey };
}

test('configured administrator authentication protects the billing configuration', async t => {
  const { send, readBillingConfig } = await startAuthApp(t, adminSecret, dashboardSecret);
  const path = '/admin/billing-config';
  assert.equal((await send(path, { 'x-admin-key': adminSecret })).body.success, true);
  assert.equal((await send(`${path}?adminKey=${adminSecret}`)).body.success, true);

  assert.equal((await send(path)).status, 403);
  assert.equal((await send(path, { 'x-admin-key': 'wrong' })).status, 403);
  assert.equal((await send(path, { 'x-admin-key': [adminSecret, adminSecret] })).status, 403);
  assert.equal((await send(`${path}?adminKey=${adminSecret}&adminKey=wrong`)).status, 403);
  assert.equal((await send(`${path}?adminKey=`)).status, 403);
  assert.equal((await send(`${path}?adminKey=${adminSecret}`, { 'x-admin-key': 'wrong' })).status, 403);
  assert.equal(readBillingConfig.mock.callCount(), 2);
});

test('dashboard, public verification, proxy and regular API key auth retain their scope', async t => {
  const { send, updateKey } = await startAuthApp(t, adminSecret, dashboardSecret);
  const billing = { [INTERNAL_OPERATION_HEADER]: BILLING_PAYMENT_OPERATION };
  const dashboard = { ...billing, 'x-dashboard-key': dashboardSecret, 'x-workspace-id': workspace.id };
  const publicProxy = { ...billing, 'x-public-verify-key': dashboardSecret };
  const adminProxy = { ...billing, 'x-admin-key': adminSecret, 'x-api-key-id': keyRecord.id };

  assert.deepEqual((await send('/verify', dashboard, 'POST')).body, {
    workspaceId: workspace.id, publicVerify: false, trustedBilling: true,
  });
  assert.equal((await send('/verify', dashboard)).body.trustedBilling, false);
  assert.equal((await send('/verify-cbe', dashboard)).body.trustedBilling, false);
  assert.equal((await send('/verify', { ...dashboard, 'x-dashboard-key': 'wrong' })).status, 401);
  assert.equal((await send('/verify', { ...dashboard, 'x-dashboard-key': [dashboardSecret, dashboardSecret] })).status, 401);
  assert.equal((await send('/verify', { ...dashboard, 'x-workspace-id': 'unknown' })).status, 404);

  assert.deepEqual((await send('/verify', publicProxy, 'POST')).body, { publicVerify: true, trustedBilling: false });
  assert.equal((await send('/verify-cbe', publicProxy)).status, 401);
  assert.equal((await send('/verify', { 'x-public-verify-key': 'wrong' })).status, 401);
  assert.equal((await send('/verify', { 'x-public-verify-key': [dashboardSecret, dashboardSecret] })).status, 401);

  assert.deepEqual((await send('/verify', adminProxy, 'POST')).body, {
    apiKeyId: keyRecord.id, publicVerify: false, trustedBilling: false,
  });
  assert.equal((await send('/verify', { 'x-admin-key': adminSecret })).status, 401);
  assert.equal((await send('/verify', { ...adminProxy, 'x-admin-key': 'wrong' })).status, 401);
  assert.equal((await send('/verify', { ...adminProxy, 'x-admin-key': [adminSecret, adminSecret] })).status, 401);
  assert.equal((await send('/verify', { ...adminProxy, 'x-api-key-id': 'unknown' })).status, 404);
  assert.equal(updateKey.mock.callCount(), 0);

  assert.deepEqual((await send('/verify', { ...billing, 'x-api-key': apiKey }, 'POST')).body, {
    apiKeyId: keyRecord.id, publicVerify: false, trustedBilling: false,
  });
  assert.equal((await send(`/verify?apiKey=${apiKey}&apiKey=wrong`)).body.apiKeyId, keyRecord.id);
  assert.equal((await send('/verify', { 'x-api-key': 'wrong' })).status, 403);
  assert.equal((await send('/verify', { 'x-api-key': [apiKey, apiKey] })).status, 403);
  assert.equal((await send('/verify')).status, 401);
  assert.equal(updateKey.mock.callCount(), 2);
});

for (const secret of [undefined, '']) {
  test(`privileged authentication fails closed when secrets are ${secret === undefined ? 'missing' : 'empty'}`, async t => {
    const { send, readBillingConfig, updateKey } = await startAuthApp(t, secret, secret);
    const compare = t.mock.method(secretComparison, 'safeEqual');
    assert.equal((await send('/admin/billing-config')).status, 403);
    assert.equal((await send('/admin/billing-config', { 'x-admin-key': adminSecret })).status, 403);
    assert.equal((await send('/admin/billing-config?adminKey=')).status, 403);
    assert.equal((await send('/verify', { 'x-admin-key': adminSecret, 'x-api-key-id': keyRecord.id })).status, 401);
    assert.equal((await send('/verify', { 'x-dashboard-key': dashboardSecret, 'x-workspace-id': workspace.id })).status, 401);
    assert.equal((await send('/verify', { 'x-public-verify-key': dashboardSecret })).status, 401);
    assert.equal(compare.mock.callCount(), 0);
    assert.equal((await send('/verify', { 'x-api-key': apiKey })).body.apiKeyId, keyRecord.id);
    assert.equal(readBillingConfig.mock.callCount(), 0);
    assert.equal(updateKey.mock.callCount(), 1);
  });
}
