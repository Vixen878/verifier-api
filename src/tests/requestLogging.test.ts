import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, readdir } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import express, { type RequestHandler } from 'express';
import { runWithSensitiveLogsSuppressed } from '../utils/sensitiveLogContext';

test('HTTP and status probe logs protect sensitive data across console and file transports', async t => {
  const previousCwd = process.cwd();
  const directory = await mkdtemp(join(tmpdir(), 'veritas-request-logs-'));
  process.chdir(directory);
  t.after(() => { process.chdir(previousCwd); });
  const capturedConsole: string[] = [];
  for (const output of [process.stdout, process.stderr]) {
    t.mock.method(output, 'write', (chunk: string | Uint8Array) => {
      capturedConsole.push(chunk.toString());
      return true;
    });
  }

  const queryKey = 'synthetic-query+key/57';
  const headerKey = 'synthetic-header-key';
  const paymentReference = 'synthetic-private-payment-reference';
  const privatePath = 'synthetic-private-path';
  const rejectedKey = 'synthetic-rejected-key';
  const nestedSecret = 'synthetic-nested-secret';
  const malformedBody = 'synthetic-invalid-json-secret';
  const authorization = 'synthetic-authorization-token';
  const probeValue = 'synthetic-private-probe';
  const forwardedValue = 'synthetic-forwarded-credential';
  const account = { id: 'fixture-key-id', key: headerKey, workspace: { id: 'fixture-workspace' } };
  const hashes = [queryKey, headerKey].map(key => createHash('sha256').update(key).digest('hex'));
  const writes: Array<{ apiKeyId: string; endpoint: string; statusCode: number; ip: string }> = [];
  const previousPrisma = global.prisma;
  global.prisma = {
    $on() {},
    apiKey: {
      findFirst: async ({ where }: { where: { OR: [{ keyHash: string }] } }) =>
        hashes.includes(where.OR[0].keyHash) ? account : null,
      update: async () => account,
    },
    usageLog: {
      create: async ({ data }: { data: typeof writes[number] }) => { writes.push(data); },
      count: async () => { throw new Error('Fixture exercises the in-memory stats fallback.'); },
    },
  } as unknown as typeof global.prisma;
  t.after(() => { global.prisma = previousPrisma; });

  const { default: logger } = await import('../utils/logger');
  logger.level = 'debug';
  t.after(() => { logger.close(); });
  const { getUsageStats, requestLogger } = await import('../middleware/requestLogger');
  const { apiKeyAuth } = await import('../middleware/apiKeyAuth');
  const app = express();
  app.use(requestLogger);
  app.use(express.json());
  app.use(apiKeyAuth as RequestHandler);
  app.post('/verify', async (req, res) => {
    await delay(1);
    logger.error(`Provider received ${req.body.reference}`, {
      failure: new Error(req.body.authorization),
      upstream: { config: { headers: [req.headers.authorization] } },
    });
    logger.info(req.body.reference);
    res.status(200).json({ repeatCount: req.query.apiKey?.length, referenceReceived: req.body.reference === paymentReference });
  });
  const links = express.Router();
  links.get('/:id', (_req, res) => { res.sendStatus(204); });
  app.use('/payment-links', links);
  app.use(((error, _req, res, _next) => {
    // A future call site passing a body-parser error must still be protected.
    logger.error(error);
    res.sendStatus(400);
  }) as express.ErrorRequestHandler);
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise<void>((resolve, reject) => {
    server.close(error => error ? reject(error) : resolve());
  }));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const valid = await fetch(`${base}/verify?%61piKey=${encodeURIComponent(queryKey)}&apiKey=${rejectedKey}&adminKey[0]=${nestedSecret}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization, 'x-forwarded-for': forwardedValue },
    body: JSON.stringify({ reference: paymentReference, authorization: nestedSecret }),
  });
  assert.equal(valid.status, 200);
  assert.deepEqual(await valid.json(), { repeatCount: 2, referenceReceived: true });
  const link = await fetch(`${base}/payment-links/${privatePath}`, { headers: { 'x-api-key': headerKey } });
  assert.equal(link.status, 204);
  const rejected = await fetch(`${base}/verify?apiKey=${rejectedKey}`);
  assert.equal(rejected.status, 403);
  const malformed = await fetch(`${base}/verify?adminKey=${nestedSecret}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: `{"authorization":"${malformedBody}"`,
  });
  assert.equal(malformed.status, 400);
  const missing = await fetch(`${base}/${privatePath}?apiKey[0]=${nestedSecret}`);
  assert.equal(missing.status, 401);
  await runWithSensitiveLogsSuppressed(async () => {
    logger.info(`Status probe reference ${probeValue}`, { response: { probeValue } });
    logger.error(new Error(probeValue));
  });
  const stats = await getUsageStats();
  assert.equal(stats.totalRequests, 5);
  assert.equal(stats.endpointStats['POST /verify'].successCount, 1);
  assert.equal(stats.endpointStats['POST /verify'].failureCount, 1);
  assert.deepEqual(writes.map(({ apiKeyId, endpoint, statusCode, ip }) => ({ apiKeyId, endpoint, statusCode, ip })), [
    { apiKeyId: account.id, endpoint: 'POST /verify', statusCode: 200, ip: '127.0.0.1' },
    { apiKeyId: account.id, endpoint: 'GET /payment-links/:id', statusCode: 204, ip: '127.0.0.1' },
  ]);

  const logDirectory = join(directory, 'logs');
  const files = (await readdir(logDirectory)).filter(name => name.endsWith('.log'));
  assert.equal(files.length, 2);
  const fileOutputs = await Promise.all(files.map(async name => {
    const filename = join(logDirectory, name);
    for (let attempt = 0; attempt < 50; attempt++) {
      const output = await readFile(filename, 'utf8');
      if (output.includes('Status provider probe activity redacted.')) return output;
      await delay(20);
    }
    assert.fail(`${name} did not capture the final probe log`);
  }));
  for (const output of [capturedConsole.join(''), ...fileOutputs]) {
    for (const value of [
      queryKey, encodeURIComponent(queryKey), headerKey, paymentReference, privatePath,
      rejectedKey, nestedSecret, malformedBody, authorization, probeValue, forwardedValue,
    ]) {
      assert.ok(!output.includes(value), 'A synthetic sensitive value reached a log transport');
    }
    assert.match(output, /Request diagnostic details omitted/);
    assert.match(output, /Status provider probe activity redacted/);
  }
  for (const output of [capturedConsole.join(''), fileOutputs[files.findIndex(name => name.startsWith('combined-'))]]) {
    assert.match(output, /Request started/);
    assert.match(output, /\/payment-links\/:id/);
    assert.match(output, /fixture-workspace/);
    assert.match(output, /"statusCode": 400/);
    assert.match(output, /"responseTime": \d+/);
    assert.match(output, /"requestId": "[0-9a-f-]{36}"/);
  }
});
