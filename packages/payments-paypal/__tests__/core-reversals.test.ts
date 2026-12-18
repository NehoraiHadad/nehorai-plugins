import { afterEach, expect, it, vi } from 'vitest';
import { amount, setup } from './core-fixture.js';

afterEach(() => vi.unstubAllGlobals());

const key = 'paypal:shop:C';
const refund = { id: 'R', amount, links: [{ rel: 'up', href: 'https://api.paypal.com/v2/payments/captures/C' }] };

async function paid() {
  const f = setup();
  await f.open();
  await f.approve();
  return f;
}

it.each([['PARTIALLY_REFUNDED', 200], ['REFUNDED', 500]] as const)(
  'recovers the original capture after %s with its refunds', async (status, refundedMinor) => {
    const f = setup();
    await f.open();
    f.state.lostCapture = true;
    f.state.captureStatus = status;
    const resource = { ...refund, status: 'COMPLETED', amount: { ...amount, value: (refundedMinor / 100).toFixed(2) } };
    f.state.refunds = [resource];
    await f.approve();
    expect(f.fulfil).not.toHaveBeenCalled();
    expect(await f.storage.latestCheckout('pack')).toMatchObject({
      state: 'closed', closedReason: refundedMinor === 500 ? 'refunded' : 'held',
    });
    expect(await f.storage.get('payment', key)).toMatchObject({ refundedMinor, disposition: { status: 'held' } });
    expect(await f.hook('PAYMENT.CAPTURE.REFUNDED', resource)).toBe('handled');
    expect(await f.storage.get('payment', key)).toMatchObject({ succeeded: true, payment: { amountMinor: 500 }, refundedMinor });
  }
);

it('requests full capture and refund representations', async () => {
  const f = await paid();
  await f.refund(200);
  expect(f.calls.filter(c => /\/(capture|refund)$/.test(c.path)).map(c => c.prefer))
    .toEqual(['return=representation', 'return=representation']);
  expect(await f.storage.get('payment', key)).toMatchObject({ refundedMinor: 200, reservedMinor: 0 });
});

it('reads a minimal refund by id and uses the current status and amount', async () => {
  const f = await paid();
  f.state.minimalRefund = true;
  f.state.refundStatus = 'PENDING';
  f.state.refundDetail = { ...refund, status: 'COMPLETED' };
  await f.refund(500);
  expect(await f.storage.get('payment', key)).toMatchObject({ refundedMinor: 500, reservedMinor: 0 });
});

it.each([undefined, { ...refund, id: 'other', status: 'COMPLETED' }])('keeps the original id on unreadable detail %j', async detail => {
  const f = await paid();
  f.state.minimalRefund = true;
  f.state.refundDetail = detail;
  await f.refund(500);
  expect(f.calls.some(c => c.path === '/v2/payments/refunds/R')).toBe(true);
  expect(await f.storage.get('payment', key)).toMatchObject({ refundedMinor: 0, reservedMinor: 500 });
  expect(await f.hook('PAYMENT.CAPTURE.REFUNDED', { ...refund, status: 'COMPLETED' })).toBe('handled');
});

it.each(['FAILED', 'DENIED', 'CANCELLED'])('releases a matching pending refund once on %s', async status => {
  const f = await paid();
  f.state.refundStatus = 'PENDING';
  await f.refund(500);
  const failed = (patch: object) => f.hook('PAYMENT.REFUND.FAILED', { ...refund, status, ...patch });
  expect(await failed({ id: 'other' })).toBe('retry');
  expect(await failed({ amount: { ...amount, value: '1.00' } })).toBe('retry');
  expect(await f.storage.get('payment', key)).toMatchObject({ reservedMinor: 500 });
  expect(await failed({})).toBe('handled');
  expect(await failed({})).toBe('handled');
  expect(await f.storage.get('payment', key)).toMatchObject({ reservedMinor: 0, refundedMinor: 0 });
  expect(await f.storage.get('reversal', 'paypal:shop:refund:req')).toMatchObject({ state: 'failed', providerRefundStatus: 'failed' });
});

it('releases a refund denied immediately', async () => {
  const f = await paid();
  f.state.refundStatus = 'DENIED';
  await f.refund(500);
  expect(await f.storage.get('payment', key)).toMatchObject({ reservedMinor: 0, refundedMinor: 0 });
});

it.each(['CANCELED_BY_BUYER', 'RESOLVED_SELLER_FAVOUR'])(
  'settles a dispute on %s', async outcome_code => {
    const f = await paid();
    await f.hook('CUSTOMER.DISPUTE.CREATED', dispute);
    expect(await f.storage.get('payment', key)).toMatchObject({ disputedMinor: 500 });
    expect(await f.hook('CUSTOMER.DISPUTE.RESOLVED', { ...dispute, dispute_outcome: { outcome_code } })).toBe('handled');
    expect(await f.storage.get('payment', key)).toMatchObject({ disputedMinor: 0, chargedBackMinor: 0 });
  }
);

it('waits for the refund details before deciding a refunded capture', async () => {
  const f = setup();
  await f.open();
  f.state.captureStatus = 'REFUNDED';
  await f.approve();
  expect(f.fulfil).not.toHaveBeenCalled();
  expect(await f.storage.latestCheckout('pack')).toMatchObject({ lastReadComplete: false });
});

const dispute = { dispute_id: 'D', dispute_amount: amount, disputed_transactions: [{ seller_transaction_id: 'C' }] };
const buyer = { outcome_code: 'RESOLVED_BUYER_FAVOUR' };

it.each(['first', 'last'])('counts the loss once with the reversal %s', async order => {
  const f = await paid();
  const part = { ...amount, value: '1.00' };
  const claim = { ...dispute, dispute_amount: part };
  await f.hook('CUSTOMER.DISPUTE.CREATED', claim);
  const reverse = () => f.hook('PAYMENT.CAPTURE.REVERSED', { id: 'C', amount: part });
  if (order === 'first') await reverse();
  const resolve = () => f.hook('CUSTOMER.DISPUTE.RESOLVED', { ...claim, dispute_outcome: buyer });
  expect(await resolve()).toBe('handled');
  if (order === 'last') await reverse();
  expect(await f.storage.get('payment', key)).toMatchObject({ disputedMinor: 0, chargedBackMinor: 100, reversalVersion: 1 });
  expect(await resolve()).toBe('handled');
});

it('releases a full hold after a full reversal', async () => {
  const f = await paid();
  await f.hook('CUSTOMER.DISPUTE.CREATED', dispute);
  await f.hook('PAYMENT.CAPTURE.REVERSED', { id: 'C', amount });
  expect(await f.hook('CUSTOMER.DISPUTE.RESOLVED', { ...dispute, dispute_outcome: buyer })).toBe('handled');
  expect(await f.storage.get('payment', key)).toMatchObject({ disputedMinor: 0, chargedBackMinor: 500 });
});

it('flags missing money and releases the whole hold for a matching partial refund', async () => {
  const f = await paid();
  const partial = { ...amount, value: '2.00' };
  await f.hook('CUSTOMER.DISPUTE.CREATED', dispute);
  await f.hook('CUSTOMER.DISPUTE.RESOLVED', { ...dispute, dispute_outcome: { ...buyer, amount_refunded: partial } });
  expect(await f.storage.get('payment', key)).toMatchObject({ disputedMinor: 500, chargedBackMinor: 0 });
  expect(await f.storage.dueReversals(f.clock.ms, 10)).toHaveLength(1);
  await f.hook('PAYMENT.CAPTURE.REFUNDED', { ...refund, status: 'COMPLETED', amount: partial });
  expect(await f.storage.get('payment', key)).toMatchObject({ disputedMinor: 0, chargedBackMinor: 0, refundedMinor: 200 });
});

it('reconciles the remaining balance on a later read without a webhook', async () => {
  const f = setup();
  await f.open();
  f.state.captureStatus = 'PARTIALLY_REFUNDED';
  f.state.refunds = [{ ...refund, status: 'COMPLETED', amount: { ...amount, value: '2.00' } }];
  await f.approve();
  f.state.captures = [{ id: 'C', status: 'REFUNDED', amount }];
  f.state.refunds.push({ ...refund, id: 'R2', status: 'COMPLETED', amount: { ...amount, value: '3.00' } });
  await f.approve();
  expect(await f.storage.get('payment', key)).toMatchObject({ refundedMinor: 500, reversalVersion: 2 });
  expect(await f.storage.latestCheckout('pack')).toMatchObject({ closedReason: 'refunded' });
  expect(f.fulfil).not.toHaveBeenCalled();
});

it('does not match an unrelated smaller refund without an outcome amount', async () => {
  const f = await paid();
  await f.hook('PAYMENT.CAPTURE.REFUNDED', { ...refund, status: 'COMPLETED', amount: { ...amount, value: '1.00' } });
  await f.hook('CUSTOMER.DISPUTE.RESOLVED', { ...dispute, dispute_outcome: buyer });
  expect(await f.storage.get('payment', key)).toMatchObject({ disputedMinor: 500, chargedBackMinor: 0 });
});

it('keeps the second dispute open when a movement has already released the first', async () => {
  const f = await paid();
  await f.hook('PAYMENT.CAPTURE.REVERSED', { id: 'C', amount });
  for (const dispute_id of ['D', 'D2']) {
    await f.hook('CUSTOMER.DISPUTE.RESOLVED', { ...dispute, dispute_id, dispute_outcome: buyer });
  }
  expect(await f.storage.get('payment', key)).toMatchObject({ disputedMinor: 500, chargedBackMinor: 500 });
});

it('prevents a late payment from reopening a refunded checkout', async () => {
  const f = setup();
  await f.open();
  f.state.captureStatus = 'REFUNDED';
  f.state.refunds = [{ ...refund, status: 'COMPLETED' }];
  await f.approve();
  f.state.captures = [{ id: 'late', status: 'COMPLETED', amount }];
  f.state.refunds = [];
  await f.approve();
  const decision = await f.runtime.resolveHold({
    paymentKey: 'paypal:shop:late', by: 'operator', note: 'late', action: 'fulfilled',
  });
  expect(decision.ok).toBe(false);
  expect(f.fulfil).not.toHaveBeenCalled();
});
