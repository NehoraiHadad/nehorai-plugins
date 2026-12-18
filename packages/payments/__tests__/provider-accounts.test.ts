import { expect, it, vi } from 'vitest';
import { createPayments } from '../src/core/index.js';
import { account, fixture, input, listed, minute } from './runtime-fixture.js';

it('isolates pages, reads, sweep and idle probes by merchant', async () => {
  const a = fixture(), b = fixture();
  const other = { ...account, merchantAccount: 'other' };
  const idle = vi.fn(async () => ({ ok: true as const, value: undefined }));
  const now = () => a.clock.ms;
  const runtime = createPayments({
    app: 'app', storage: a.storage, handlers: a.handlers, now,
    providers: [{ ...a.provider, account }, { ...b.provider, account: other, keepAlive: idle }],
  });
  await runtime.startCheckout(input);
  expect((await runtime.startCheckout({ ...input, account: other })).status).toBe('order_changed');
  a.clock.ms += 61 * minute;
  await runtime.runDue({ limit: 10, deadlineMs: now() + minute });
  expect(idle).toHaveBeenCalledOnce();
  expect(a.observations).toContain('a.1');
  await runtime.startCheckout({ ...input, account: other, order: { ...input.order, id: 'b' } });
  await runtime.settle('b.1');
  expect(b.pages).toEqual(['app:b.1']);
  expect(b.observations).toEqual(['b.1']);
});

function setup() {
  const f = fixture();
  const capture = vi.fn(async () => {
    f.payments.push(listed());
    return { ok: false as const, error: { kind: 'unknown_outcome' as const, retryable: false, message: 'lost' } };
  });
  const provider = {
    ...f.provider, account, prepareCapture: async () => capture,
    async openPage() {
      return { ok: true as const, value: { url: 'https://pay', amountMinor: 500, currency: 'ILS',
        expiresAtMs: f.clock.ms + minute, providerOrderId: 'O' } };
    },
  };
  return { ...f, capture, runtime: createPayments({
    app: 'app', storage: f.storage, handlers: f.handlers, now: () => f.clock.ms, provider,
  }) };
}

it('stores the order id together with the approval link', async () => {
  const { runtime, storage } = setup();
  await runtime.startCheckout(input);
  expect((await storage.latestCheckout('a'))?.page).toMatchObject({ url: 'https://pay', providerOrderId: 'O' });
});

it('claims once and recovers a lost capture from the order read', async () => {
  const { runtime, storage, capture, grants } = setup();
  await runtime.startCheckout(input);
  const approve = () => runtime.approveReference('app:a.1', account, 'O');
  await Promise.all([approve(), approve()]);
  expect(capture).toHaveBeenCalledOnce();
  expect(await storage.get('attempt', 'capture:a.1')).toMatchObject({ state: 'succeeded', providerIds: { paymentId: '1' } });
  expect(grants.size).toBe(1);
});

it('cannot cancel while capture is in flight', async () => {
  const { runtime, capture } = setup();
  let release!: () => void;
  let started!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  const sent = new Promise<void>(resolve => { started = resolve; });
  capture.mockImplementationOnce(async () => {
    started();
    await pending;
    return { ok: false, error: { kind: 'unknown_outcome', retryable: false, message: 'lost' } };
  });
  await runtime.startCheckout(input);
  const result = runtime.approveReference('app:a.1', account, 'O');
  await sent;
  const canceled = await runtime.cancel('a');
  release();
  await result;
  expect(canceled).toBe('not_settled');
});
