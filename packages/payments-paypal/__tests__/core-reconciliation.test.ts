import { afterEach, expect, it, vi } from 'vitest';
import { amount, reference, setup } from './core-fixture.js';

afterEach(() => vi.unstubAllGlobals());

const key = 'paypal:shop:C';
const part = { ...amount, value: '1.00' };
const completed = (id: string) => ({ id, amount: part, status: 'COMPLETED' });
const claim = { dispute_id: 'D', dispute_amount: part, disputed_transactions: [{ seller_transaction_id: 'C' }] };
const resolved = { ...claim, dispute_outcome: { outcome_code: 'RESOLVED_BUYER_FAVOUR' } };

it.each(['REFUNDED', 'PARTIALLY_REFUNDED'])('retains %s evidence across a delayed capture read', async status => {
  const f = setup();
  await f.open();
  f.state.lostCapture = true;
  const fetch = globalThis.fetch;
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let started!: () => void;
  const reading = new Promise<void>(resolve => { started = resolve; });
  let delayed = false;
  vi.stubGlobal('fetch', async (...args: Parameters<typeof fetch>) => {
    const response = await fetch(...args);
    if (String(args[0]).endsWith('/orders/O') && f.state.captures[0] && !delayed) {
      delayed = true;
      started();
      await gate;
    }
    return response;
  });
  const slow = f.approve();
  await reading;
  f.clock.ms++;
  f.state.captures = [{ id: 'C', status, amount }];
  await f.approve();
  release();
  await slow;
  expect(f.fulfil).not.toHaveBeenCalled();
  expect(await f.storage.latestCheckout('pack')).toMatchObject({
    lastReadComplete: false, payments: [{ shown: 'unsure', payment: { paymentId: 'C' } }],
  });
  f.clock.ms++;
  f.state.captures = [{ id: 'C', status: 'COMPLETED', amount }];
  await f.approve();
  expect(f.fulfil).not.toHaveBeenCalled();
  f.clock.ms++;
  f.state.captures = [{ id: 'C', status, amount }];
  f.state.refunds = [{ ...completed('R'), amount: status === 'REFUNDED' ? amount : part }];
  await f.approve();
  expect(await f.storage.get('payment', key)).toMatchObject({ refundedMinor: status === 'REFUNDED' ? 500 : 100 });
});

it('keeps the refund evidence when details arrive within the same millisecond', async () => {
  const f = setup();
  await f.open();
  f.state.captureStatus = 'REFUNDED';
  await f.approve();
  f.state.refunds = [{ ...completed('R'), amount }];
  await f.approve();
  f.clock.ms++;
  f.state.captures = [{ id: 'C', status: 'COMPLETED', amount }];
  f.state.refunds = [];
  await f.approve();
  expect(f.fulfil).not.toHaveBeenCalled();
  expect(await f.storage.get('payment', key)).toMatchObject({ refundedMinor: 500 });
});

it.each(['hook', 'read'])('keeps a later buyer dispute open after a historical refund via %s', async source => {
  const f = setup();
  await f.open();
  await f.approve();
  const historical = { ...completed('old'), create_time: new Date(f.clock.ms).toISOString(),
    links: [{ rel: 'up', href: 'https://api.paypal.com/v2/payments/captures/C' }] };
  if (source === 'hook') await f.hook('PAYMENT.CAPTURE.REFUNDED', historical);
  f.clock.ms++;
  await f.hook('CUSTOMER.DISPUTE.CREATED', claim);
  await f.hook('CUSTOMER.DISPUTE.RESOLVED', resolved);
  if (source === 'read') {
    f.state.captures = [{ id: 'C', status: 'PARTIALLY_REFUNDED', amount }];
    f.state.refunds = [historical];
    await f.approve();
  }
  expect(await f.storage.get('payment', key)).toMatchObject({ refundedMinor: 100, disputedMinor: 100 });
  expect(await f.storage.dueReversals(f.clock.ms, 10)).toMatchObject([{ state: 'open' }]);
  expect((await f.refund(400)).ok).toBe(false);
  await f.hook('PAYMENT.CAPTURE.REVERSED', { id: 'C', amount: part });
  expect(await f.storage.get('reversal', 'paypal:shop:dispute:D')).toMatchObject({
    state: 'closed', movementId: 'paypal:shop:chargeback:C',
  });
});

it('does not date an older refund by the time its detail response arrived', async () => {
  const f = setup();
  await f.open();
  await f.approve();
  f.state.minimalRefund = true;
  f.state.refundDetail = { ...completed('R'), create_time: new Date(f.clock.ms - 1).toISOString() };
  await f.refund(100);
  await f.hook('CUSTOMER.DISPUTE.CREATED', claim);
  await f.hook('CUSTOMER.DISPUTE.RESOLVED', resolved);
  expect(await f.storage.get('payment', key)).toMatchObject({ refundedMinor: 100, disputedMinor: 100 });
});

it('settles the reserved refund before an external refund in the same read', async () => {
  const f = setup();
  await f.open();
  await f.approve();
  f.state.refundStatus = 'PENDING';
  await f.refund(100);
  f.state.captures = [{ id: 'C', status: 'PARTIALLY_REFUNDED', amount }];
  f.state.refunds = [completed('external'), completed('R')];
  await f.approve();
  expect(await f.storage.get('payment', key)).toMatchObject({ reservedMinor: 0, refundedMinor: 200 });
});

it('reports every rejected refund after applying independent proofs', async () => {
  const f = setup();
  await f.open();
  await f.approve();
  const record = f.runtime.refunds.recordExternalRefund;
  vi.spyOn(f.runtime.refunds, 'recordExternalRefund').mockImplementation(async (id, proof) =>
    proof.reference === 'good' ? record(id, proof) : { ok: false, reason: 'refused' });
  f.state.captures = [{ id: 'C', status: 'PARTIALLY_REFUNDED', amount }];
  f.state.refunds = ['bad1', 'good', 'bad2'].map(completed);
  await expect(f.approve()).rejects.toThrow(/bad1.*bad2/);
  expect(await f.storage.get('payment', key)).toMatchObject({ refundedMinor: 100 });
});

it.each(['DECLINED', 'DENIED'])('reads the order for PAYMENT.CAPTURE.%s', async name => {
  const f = setup();
  await f.open();
  f.state.captures = [{ id: 'C', status: 'DECLINED', amount }];
  expect(await f.hook('PAYMENT.CAPTURE.' + name, { custom_id: reference })).toBe('handled');
  expect(await f.storage.latestCheckout('pack')).toMatchObject({ payments: [{ shown: 'declined' }] });
});
