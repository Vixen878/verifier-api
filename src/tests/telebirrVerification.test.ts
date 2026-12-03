import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import test, { type TestContext } from 'node:test';
import axios, { AxiosError, AxiosHeaders, CanceledError, type AxiosRequestConfig } from 'axios';
import express, { type NextFunction, type Request, type Response } from 'express';
import { TelebirrVerificationError, verifyTelebirr } from '../services/verifyTelebirr';
import { BILLING_PAYMENT_OPERATION, markTrustedInternalOperation } from '../utils/trustedInternalOperation';

const receipt = {
    receiptNo: 'RECEIPT123',
    payerName: 'Test payer',
    payerTelebirrNo: '',
    creditedPartyName: '',
    creditedPartyAccountNo: '',
    transactionStatus: 'Completed',
    paymentDate: '',
    settledAmount: '',
    serviceFee: '',
    serviceFeeVAT: '',
    totalPaidAmount: '',
    bankName: '',
    customerNote: '',
};

const rejection = { success: true, data: {}, receipt_outcome: 'upstream_rejected' };
const allowRejection = { acceptOwnedRejection: true };

function mockRelays(
    t: TestContext,
    name: string,
    first: { body: unknown; redirectedTo?: string; untrusted?: boolean; status?: number },
    next: 'failure' | 'deadline' | 'receipt',
    configureOwned = true,
) {
    const primary = `https://${name}.relay.example.test/verify.php?reference=`;
    const fallback = `https://${name}.community.example.test/receipt?reference=`;
    const configuredOwned = first.untrusted ? fallback : primary;
    const env: NodeJS.ProcessEnv = {
        FALLBACK_PROXIES: `${primary},${fallback}`,
        SKIP_PRIMARY_VERIFICATION: 'true',
        TELEBIRR_PROXY_KEY: '',
        TELEBIRR_OWNED_REJECTION_RELAY_URL: configureOwned ? configuredOwned : undefined,
        TELEBIRR_MAX_PARALLEL_PROXIES: '1',
        TELEBIRR_PROXY_TIMEOUT_MS: '500',
        TELEBIRR_TOTAL_TIMEOUT_MS: next === 'deadline' ? '40' : '1000',
    };
    const previous = Object.keys(env).map(key => [key, process.env[key]] as const);
    function setEnv(key: string, value: string | undefined) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
    }
    for (const [key, value] of Object.entries(env)) setEnv(key, value);
    t.after(() => { for (const [key, value] of previous) setEnv(key, value); });

    function response(url: string, data: unknown, status = 200, finalUrl = url) {
        return {
            data, status, statusText: '', headers: {},
            config: { headers: new AxiosHeaders() },
            request: { res: { responseUrl: finalUrl } },
        };
    }

    return t.mock.method(axios, 'get', async (url: string, config?: AxiosRequestConfig) => {
        if (url.startsWith(primary)) {
            const reply = response(url, first.body, first.status, first.redirectedTo);
            if (reply.status >= 500) {
                throw new AxiosError('Relay error', 'ERR_BAD_RESPONSE', undefined, undefined, reply);
            }
            return reply;
        }
        assert.ok(url.startsWith(fallback), 'Only mocked relay URLs may be requested');
        if (next === 'receipt') return response(url, { success: true, data: receipt });
        if (next === 'deadline') {
            return new Promise<never>((_resolve, reject) => {
                config?.signal?.addEventListener?.('abort', () => reject(new CanceledError()), { once: true });
            });
        }
        throw new AxiosError('Relay error', 'ERR_BAD_RESPONSE', undefined, undefined, response(url, {}, 503));
    });
}

test('owned rejection survives a later 5xx or relay-pool deadline', async t => {
    for (const next of ['failure', 'deadline'] as const) {
        await t.test(next, async t => {
            const get = mockRelays(t, next, { body: rejection }, next);
            assert.equal(await verifyTelebirr('synthetic', allowRejection), null);
            assert.equal(get.mock.callCount(), 2);
        });
    }
});

test('valid receipt beats a rejection or an inconsistent marker', async t => {
    await t.test('later receipt wins', async t => {
        mockRelays(t, 'later', { body: rejection }, 'receipt');
        assert.deepEqual(await verifyTelebirr('synthetic', allowRejection), receipt);
    });
    await t.test('receipt in marked envelope wins', async t => {
        const get = mockRelays(t, 'marked', { body: { ...rejection, data: receipt } }, 'failure');
        assert.deepEqual(await verifyTelebirr('synthetic', allowRejection), receipt);
        assert.equal(get.mock.callCount(), 1);
    });
});

test('only opted-in verification callers can trust a marker from the owned HTTPS endpoint', async t => {
    const cases = [
        { name: 'community', first: { body: rejection, untrusted: true } },
        { name: 'redirect', first: { body: rejection, redirectedTo: 'https://elsewhere.example.test/verify.php?reference=synthetic' } },
        { name: 'legacy', first: { body: { success: true, data: {} } } },
        { name: 'transport', first: { body: rejection, status: 503 } },
        { name: 'disabled', first: { body: rejection }, configureOwned: false },
        { name: 'shared', first: { body: rejection }, dedicated: false },
    ];
    for (const item of cases) {
        await t.test(item.name, async t => {
            mockRelays(t, item.name, item.first, 'failure', item.configureOwned);
            await assert.rejects(
                () => verifyTelebirr('synthetic', item.dedicated === false ? undefined : allowRejection),
                (error: unknown) => error instanceof TelebirrVerificationError && error.kind === 'transport',
            );
        });
    }
});

test('metered Telebirr requests reserve and settle one credit without duplicate refunds', { timeout: 10000 }, async t => {
    let balance = 2;
    let resetAt = new Date('2030-01-01');
    let debits = 0;
    let refunds = 0;
    let refundWrites = 0;
    let failRefund = false;
    let refundReservations = 0;
    let verifyCalls = 0;
    const responses = new Map<string, Response>();
    let batchResponse: Response | undefined;
    let startTwo!: () => void;
    const bothStarted = new Promise<void>(resolve => { startTwo = resolve; });
    let unblockLookups!: () => void;
    const lookupsReleased = new Promise<void>(resolve => { unblockLookups = resolve; });
    let pendingLookups = 0;

    const workspace = {
        updateMany: async ({ where, data }: {
            where: { id: string; verificationCredits?: { gte: number }; verificationCreditsResetAt?: Date };
            data: { verificationCredits: { decrement?: number; increment?: number } };
        }) => {
            assert.equal(where.id, 'test-workspace');
            const { decrement, increment } = data.verificationCredits;
            if (decrement !== undefined) {
                assert.equal(where.verificationCredits?.gte, decrement);
                if (balance < decrement) return { count: 0 };
                balance -= decrement;
                debits += decrement;
            }
            if (increment !== undefined) {
                if (failRefund) throw new Error('Test refund write failed');
                assert.ok(increment >= 1);
                if (where.verificationCreditsResetAt?.getTime() !== resetAt.getTime()) return { count: 0 };
                balance += increment;
                refunds += increment;
                refundWrites++;
            }
            return { count: 1 };
        },
        findUniqueOrThrow: async () => ({ verificationCreditsResetAt: resetAt }),
    };
    const previousClient = global.prisma;
    // Seed the application's Prisma singleton before importing the route and gate.
    global.prisma = {
        $on() {},
        $transaction: async (work: (tx: { workspace: typeof workspace }) => unknown) => {
            refundReservations++;
            return work({ workspace });
        },
        workspace,
        planPricingConfig: { findUnique: async () => ({ freeBatchMaxReferences: 5, businessBatchMaxReferences: 5 }) },
    } as unknown as typeof global.prisma;
    t.after(() => { global.prisma = previousClient; });
    const { refundTelebirrVerificationCredit, verifyQuotaGate } = await import('../middleware/tierGate');
    const { createVerifyTelebirrRouter } = await import('../routes/verifyTelebirrRoute');
    const { default: universalRouter } = await import('../routes/verifyUniversalRoute');
    const { default: batchRouter } = await import('../routes/verifyBatch');
    mockRelays(t, 'billing-rejection', { body: rejection }, 'failure');
    const telebirr = await import('../services/verifyTelebirr');
    const verifyRealTelebirr = telebirr.verifyTelebirr;
    t.mock.method(telebirr, 'verifyTelebirr', async (reference: string, options?: { acceptOwnedRejection?: boolean }) => {
        if (reference === 'GOODREF001') return receipt;
        if (reference === 'FAILREF001') throw new TelebirrVerificationError('Relay unavailable', undefined, 'transport');
        if (reference === 'BROKEN0001') throw new Error('Unexpected Telebirr failure');
        if (reference === 'ROLLOVER01') {
            resetAt = new Date('2030-03-01');
            balance = 10;
            throw new TelebirrVerificationError('Relay unavailable', undefined, 'transport');
        }
        return verifyRealTelebirr(reference, options);
    });
    const cbeBirr = await import('../services/verifyCBEBirr');
    t.mock.method(cbeBirr, 'verifyCBEBirr', async () => ({
        success: false as const, error: 'CBE Birr unavailable', statusCode: 503,
    }));

    const app = express();
    app.use(express.json());
    function setTestContext(req: Request, res: Response, next: NextFunction): void {
        const reference = req.body?.reference;
        if (req.baseUrl === '/verify-batch') batchResponse = res;
        if (typeof reference === 'string') responses.set(reference, res);
        if (reference === 'unmetered') {
            next();
            return;
        }
        if (reference === 'trusted-billing') {
            markTrustedInternalOperation(req, BILLING_PAYMENT_OPERATION);
        }
        const account = {
            tier: reference === 'unlimited' ? 'BUSINESS' : 'FREE',
            verificationCredits: reference === 'stale-balance' ? 1 : balance,
            creditHolderId: 'test-workspace',
        };
        Object.assign(req, {
            workspaceContext: { workspace: account },
            resolvedPlanState: {
                account,
                billingConfig: { businessUnlimitedVerifications: true, freeBatchMaxReferences: 5 },
            },
        });
        next();
    }
    app.use('/verify', setTestContext, verifyQuotaGate, universalRouter);
    app.use('/verify-batch', setTestContext, verifyQuotaGate, batchRouter);
    app.use('/verify-cbe', setTestContext, verifyQuotaGate, async (_req, res) => {
        await refundTelebirrVerificationCredit(res);
        res.sendStatus(502);
    });
    const productionRouter = createVerifyTelebirrRouter();
    const fixtureRouter = createVerifyTelebirrRouter(async reference => {
        verifyCalls++;
        if (reference === 'verified') return receipt;
        if (reference === 'no-receipt') return null;
        if (reference === 'unexpected') throw new Error('Unexpected test error');
        if (reference === 'duplicate') {
            const response = responses.get(reference)!;
            const first = refundTelebirrVerificationCredit(response);
            assert.equal(refundTelebirrVerificationCredit(response), first);
            await first;
        }
        if (reference.startsWith('concurrent')) {
            if (++pendingLookups === 2) startTwo();
            await lookupsReleased;
        }
        if (reference === 'rollover') {
            resetAt = new Date('2030-02-01');
            balance = 10;
        }
        throw new TelebirrVerificationError('Relay unavailable', 'Transport failure', 'transport');
    });
    app.use('/verify-telebirr', setTestContext, verifyQuotaGate, (req, res, next) => {
        const router = req.body?.reference === 'owned-rejection' ? productionRouter : fixtureRouter;
        router(req, res, next);
    });

    const server = app.listen(0, '127.0.0.1');
    try {
        await new Promise<void>((resolve, reject) => {
            server.once('listening', resolve);
            server.once('error', reject);
        });
        const { port } = server.address() as AddressInfo;
        async function request(
            reference: unknown,
            path = '/verify-telebirr',
            body: Record<string, unknown> = { reference },
        ) {
            const response = await fetch(`http://127.0.0.1:${port}${path}`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(body),
            });
            const result = response.headers.get('Content-Type')?.includes('application/json')
                ? await response.json()
                : await response.text();
            return { status: response.status, body: result };
        }
        async function post(reference: unknown, path?: string): Promise<number> {
            return (await request(reference, path)).status;
        }

        assert.equal(await post('   '), 400);
        assert.deepEqual(await request(123), {
            status: 400, body: { success: false, error: 'Missing reference.', creditOutcome: 'not_used' },
        });
        assert.equal(await post(undefined), 400);
        assert.equal(await post('verified', '/verify-telebirr/unknown'), 404);
        assert.equal(verifyCalls, 0);
        assert.equal(debits, 0);

        assert.deepEqual(await request('verified'), { status: 200, body: { success: true, data: receipt, creditOutcome: 'used' } });
        assert.equal(balance, 1);
        assert.deepEqual(await request('no-receipt'), {
            status: 404,
            body: { success: false, error: 'Receipt not found or could not be processed.', creditOutcome: 'used' },
        });
        assert.equal(balance, 0);
        assert.equal(await post('verified'), 402);
        assert.equal(verifyCalls, 2);
        for (const reference of ['unlimited', 'unmetered', 'trusted-billing']) {
            assert.deepEqual(await request(reference), {
                status: 502,
                body: { success: false, error: 'Relay unavailable', details: 'Transport failure', creditOutcome: 'not_used' },
            });
        }
        assert.equal(refunds, 0);
        assert.equal(debits, 2);
        assert.equal(balance, 0);

        balance = 2;
        const duplicate = await request('duplicate');
        assert.equal(duplicate.status, 502);
        assert.equal(duplicate.body.creditOutcome, 'refunded');
        assert.equal(refunds, 1);
        assert.equal(balance, 2);
        assert.equal(await post('unexpected', '/VERIFY-TELEBIRR'), 500);
        assert.equal(refunds, 2);
        assert.equal(balance, 2);

        const running = Promise.all([post('concurrent-1'), post('concurrent-2')]);
        await bothStarted;
        assert.equal(balance, 0);
        assert.equal(await post('stale-balance'), 402);
        unblockLookups();
        assert.deepEqual(await running, [502, 502]);
        assert.equal(refunds, 4);
        assert.equal(balance, 2);

        assert.equal(await post('rollover'), 502);
        assert.equal(balance, 10);
        assert.equal(refunds, 4);

        assert.equal(await post('other-provider', '/verify-cbe'), 502);
        assert.equal(balance, 9);
        assert.equal(refunds, 4);

        assert.deepEqual(await request('owned-rejection'), {
            status: 404,
            body: { success: false, error: 'Receipt not found or could not be processed.', creditOutcome: 'used' },
        });
        assert.equal(balance, 8);
        assert.equal(refunds, 4);

        assert.deepEqual(await request('GOODREF001', '/verify'), {
            status: 200,
            body: { success: true, data: receipt, creditOutcome: 'used' },
        });
        assert.equal(balance, 7);
        assert.equal(await post('MISSREF001', '/verify'), 404);
        assert.equal(balance, 6);
        const upstreamFailure = await request('FAILREF001', '/verify');
        assert.equal(upstreamFailure.status, 502);
        assert.equal(upstreamFailure.body.creditOutcome, 'refunded');
        assert.equal(balance, 6);
        assert.equal(await post('BROKEN0001', '/verify'), 500);
        assert.equal(balance, 6);
        assert.equal(refunds, 6);

        const cbeBirrItem = { reference: 'CBEFAL0001', phoneNumber: '251911111111' };
        const beforeOtherProvider = refundReservations;
        assert.equal((await request(undefined, '/verify', cbeBirrItem)).status, 503);
        assert.equal(balance, 5);
        assert.equal(refundReservations, beforeOtherProvider);
        assert.equal(refunds, 6);

        balance = 10;
        const beforeBatchRefundWrites = refundWrites;
        const mixed = await request(undefined, '/verify-batch', {
            references: [
                { reference: 'GOODREF001' },
                { reference: 'MISSREF001' },
                { reference: 'FAILREF001' },
                { reference: 'FAILREF001' },
                cbeBirrItem,
            ],
        });
        assert.equal(mixed.status, 200);
        assert.equal(mixed.body.succeeded, 1);
        assert.deepEqual(mixed.body.results.map((item: { httpStatus: number; creditOutcome?: string }) =>
            [item.httpStatus, item.creditOutcome]), [
            [200, 'used'], [404, 'used'], [502, 'refunded'], [502, 'refunded'], [503, 'used'],
        ]);
        assert.deepEqual(mixed.body.results.map((item: { provider: string; error?: string }) => [item.provider, item.error]), [
            ['TELEBIRR', undefined],
            ['TELEBIRR', 'Receipt not found or could not be processed.'],
            ['TELEBIRR', 'Relay unavailable'],
            ['TELEBIRR', 'Relay unavailable'],
            ['CBE_BIRR', 'CBE Birr unavailable'],
        ]);
        assert.equal(balance, 7);
        assert.equal(refunds, 8);
        assert.equal(refundWrites, beforeBatchRefundWrites + 1);
        assert.ok(batchResponse);
        await Promise.all([2, 2, 3, 4, 5].map(index => refundTelebirrVerificationCredit(batchResponse!, index)));
        assert.equal(balance, 7);
        assert.equal(refunds, 8);

        const rollover = await request(undefined, '/verify-batch', { references: [{ reference: 'ROLLOVER01' }] });
        assert.equal(rollover.status, 200);
        assert.equal(rollover.body.results[0].success, false);
        assert.equal(rollover.body.results[0].creditOutcome, undefined);
        assert.equal(balance, 10);
        assert.equal(refunds, 8);

        failRefund = true;
        const unsettled = await request('FAILREF001', '/verify');
        assert.equal(unsettled.status, 502);
        assert.equal(unsettled.body.creditOutcome, undefined);
        assert.equal(balance, 9);
    } finally {
        unblockLookups();
        server.closeAllConnections();
        await new Promise<void>(resolve => server.close(() => resolve()));
    }
});
