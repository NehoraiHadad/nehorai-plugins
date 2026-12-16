/**
 * Which rows of the company's listing may be money paid on this checkout's page. The page always
 * sends our reference and charges one total, so a row without the reference keeps a checkout open
 * only when it may have moved exactly that total outside a standing order.
 */
import { describe, expect, it } from 'vitest';
import { decideCheckout, openCheckout } from '@nehorai/payments/core';
import { faultFetch, reply } from '@nehorai/payments-conformance';
import { SumitBilling, checkoutOutcome, createSumitCheckoutProvider } from '../src/index.js';
import { isOtherReference } from '../src/billing/checkout.js';
import { AMOUNT, REFERENCE, envelope, listData, listedForm, pagePayment, standingOrderPayment, validPagePayment } from './fixtures/sumit-billing.js';
import { liveBillingApprovalListed, liveRenewalDeclineListed } from './fixtures/sumit-live.js';

const OPENED_AT_MS = Date.parse('2026-12-14T21:20:01Z');
const READ_AT_MS = Date.parse('2026-12-16T06:00:00Z');
type Row = Record<string, unknown>;

/** A valid payment of this checkout's total, as listed, that does not carry our reference. */
const stranger = (changes: Row = {}): Row => listedForm(validPagePayment({ ID: 9, CustomerID: 5, ExternalIdentifier: null, ...changes })) as Row;
const method = (changes: Row): Row => ({ ...(validPagePayment().PaymentMethod as Row), ...changes });
const instalments = { FirstPaymentAmount: 4, NonFirstPaymentAmount: 3 };

async function judge(rows: Row[], paid: boolean) {
  const ours = validPagePayment({ ID: 1 });
  const listed = envelope(listData(paid ? [listedForm(ours), ...rows] : rows));
  const answers = () => [listed, envelope({ Payment: ours })].map((body) => reply(body));
  const billing = () => new SumitBilling({ companyId: 7, apiKey: 'test', fetch: faultFetch(answers()).fetch });

  const found = await billing().findPaymentsByReference(REFERENCE, { from: new Date(OPENED_AT_MS), to: new Date(READ_AT_MS) });
  if (!found.ok) throw new Error(found.error.message);
  const outcome = checkoutOutcome(found.value, AMOUNT);

  const opened = openCheckout({
    app: 'sc', account: { provider: 'sumit', merchantAccount: '7' }, latest: null, nowMs: OPENED_AT_MS, validForMs: 60 * 60_000,
    order: { id: 'ord-1', kind: 'credits', subjectId: 'user-1', ...AMOUNT, latePayment: 'grant', details: {} },
  });
  if (opened.status !== 'open') throw new Error('expected an open checkout');
  const before = { ...opened.checkout, reference: REFERENCE };
  const provider = () => createSumitCheckoutProvider(billing(), { now: () => READ_AT_MS });
  const observation = await (await provider().observe([before]))(before);
  const other = { ...before, reference: 'sc:unrelated' };
  const batch = await provider().observe([other, before]);
  expect(await batch(other)).toEqual(await (await provider().observe([other]))(other));
  expect(await batch(before)).toEqual(observation);
  if (observation.status !== 'read') throw new Error('expected a listing');
  const { checkout } = decideCheckout(before, observation, READ_AT_MS);
  // The same listing again, on the checkout as an earlier listing of our own payment (or none) left it.
  const settled = decideCheckout(before, { status: 'read', readAtMs: READ_AT_MS - 1, complete: true, payments: observation.payments.filter((p) => p.payment.paymentId === '1').map((p) => ({ ...p, shown: 'succeeded' as const })) }, READ_AT_MS).checkout;
  const again = decideCheckout(settled, observation, READ_AT_MS);
  const stored = { before: settled.state, after: again.checkout.state, decisions: again.checkout.payments.map((p) => [p.payment.paymentId, p.decision]), effects: again.writes.filter((w) => w.type !== 'checkout') };
  return { stored, outcome, complete: observation.complete, state: checkout.state, closedReason: checkout.closedReason, winner: checkout.winningPaymentId };
}

const elsewhere: Array<[string, Row]> = [
  ['a manual card payment of another amount', stranger({ Amount: 10 })],
  ['a manual card payment of the same number in another currency', stranger({ Currency: 1 })],
  ['a payment that is not by card, of another amount', stranger({ Amount: 10, PaymentMethod: method({ Type: 0 }) })],
  ['a negative amount, such as a refund (not recorded)', stranger({ Amount: -1 })],
  ['a payment in instalments, of another amount', stranger({ Amount: 10, ...instalments })],
  ['an identifier in Hebrew, for the same amount', stranger({ ExternalIdentifier: 'הזמנה 5' })],
  ['an identifier in Hebrew on a row that cannot be read whole', stranger({ ExternalIdentifier: 'הזמנה 5', ...instalments })],
  ['an identifier of symbols', stranger({ ExternalIdentifier: '😀' })],
  ['our reference in another case, for another amount', stranger({ ExternalIdentifier: REFERENCE.toUpperCase(), Amount: 10 })],
  ['our reference in another case, for another amount, not read whole', stranger({ ExternalIdentifier: REFERENCE.toUpperCase(), Amount: 10, Extra: 1 })],
  ['an identifier longer than any of ours', stranger({ ExternalIdentifier: 'x'.repeat(1001) })],
  ['another checkout’s row that cannot be read whole', stranger({ ExternalIdentifier: 'sc:other', Amount: 1.005 })],
  ['the recorded decline of a scheduled renewal', liveRenewalDeclineListed],
  ['a declined renewal that cannot be read whole', { ...liveRenewalDeclineListed, Extra: 1 }],
  ['a manual card decline of the same amount', pagePayment({ ID: 9, ExternalIdentifier: null })],
  ['a decline of the same amount that is not by card', pagePayment({ ID: 9, ExternalIdentifier: null, PaymentMethod: method({ Type: 0 }) })],
  ['a decline of the same amount that cannot be read whole', pagePayment({ ID: 9, ExternalIdentifier: null, Extra: 1 })],
  ['a charged renewal of the same amount', listedForm(standingOrderPayment({ ID: 9 })) as Row],
  ['a charged renewal that cannot be read whole', { ...(listedForm(standingOrderPayment({ ID: 9 })) as Row), Extra: 1 }],
];

describe('a payment made elsewhere in the company', () => {
  it.each(elsewhere)('%s lets an unpaid checkout close', async (_, row) => {
    expect(await judge([row], false)).toMatchObject({ outcome: { status: 'not_paid' }, complete: true, closedReason: 'unpaid', stored: { before: 'closed', after: 'closed', decisions: [], effects: [] } });
  });
  it.each(elsewhere)('%s leaves a paid checkout paid', async (_, row) => {
    expect(await judge([row], true)).toMatchObject({ outcome: { status: 'paid', payment: { paymentId: '1' } }, complete: true, state: 'paid', winner: '1', stored: { before: 'paid', after: 'paid', decisions: [['1', 'fulfilled']], effects: [] } });
  });
});

const maybeOurs: Array<[string, Row]> = [
  ['a card payment of our total without a reference', stranger()],
  ['the recorded approval, had it lost its reference', { ...liveBillingApprovalListed, ExternalIdentifier: null }],
  ['a payment of our total that is not by card', stranger({ PaymentMethod: method({ Type: 0 }) })],
  ['a payment of our total in instalments', stranger(instalments)],
  ['an amount that cannot be read', stranger({ Amount: 1.005 })],
  ['no amount', stranger({ Amount: null })],
  ['our total in a currency that cannot be read', stranger({ Currency: 99 })],
  ['an identifier that cannot be read', stranger({ ExternalIdentifier: 5 })],
  ['a blank identifier', stranger({ ExternalIdentifier: ' ' })],
  ['our reference in another case', stranger({ ExternalIdentifier: REFERENCE.toUpperCase() })],
  ['our reference between direction marks', stranger({ ExternalIdentifier: `\u200f${REFERENCE}\u200f` })],
  ['our reference with a space after it', stranger({ ExternalIdentifier: `${REFERENCE} ` })],
  ['our reference damaged on the way', stranger({ ExternalIdentifier: `${REFERENCE}\ufffd` })],
  ['our reference with half a surrogate pair', stranger({ ExternalIdentifier: `${REFERENCE}\ud800` })],
  ['a decline but for no statement of whether it is valid', pagePayment({ ID: 9, ExternalIdentifier: null, ValidPayment: null })],
  ['a decline that names an authorization', pagePayment({ ID: 9, ExternalIdentifier: null, AuthNumber: '123' })],
  ['a decline that names a document and cannot be read whole', pagePayment({ ID: 9, ExternalIdentifier: null, DocumentID: 4, Extra: 1 })],
  ['a decline with the approval status', pagePayment({ ID: 9, ExternalIdentifier: null, Status: '000', StatusDescription: null })],
  ['a decline whose text is an approval’s', pagePayment({ ID: 9, ExternalIdentifier: null, StatusDescription: ' (קוד 000)' })],
  ['another amount, with an id that cannot be read', stranger({ ID: 'x', Amount: 10 })],
];

describe('a payment that may be ours', () => {
  it.each(maybeOurs)('%s keeps an unpaid checkout open', async (_, row) => {
    expect(await judge([row], false)).toMatchObject({ outcome: { status: 'unknown' }, complete: false, closedReason: null, stored: { before: 'closed', after: 'closed', decisions: [], effects: [] } });
  });
  it.each(maybeOurs)('%s keeps a paid listing incomplete, and a paid checkout paid', async (_, row) => {
    expect(await judge([row], true)).toMatchObject({ outcome: { status: 'unknown' }, complete: false, stored: { before: 'paid', after: 'paid', decisions: [['1', 'fulfilled']], effects: [] } });
  });
  it('stays a candidate, and one of another amount does not', async () => {
    const { outcome } = await judge([stranger(), stranger({ ID: 10, Amount: 10 })], false);
    expect(outcome).toMatchObject({ status: 'unknown', candidates: [{ paymentId: '9' }] });
    expect(outcome.status === 'unknown' && outcome.candidates).toHaveLength(1);
  });
});

describe('what a row elsewhere cannot hide', () => {
  it.each([
    ['another amount', stranger({ ID: 1, Amount: 10 })],
    ['another amount, not read whole', stranger({ ID: 1, Amount: 10, ...instalments })],
    ['another reference', stranger({ ID: 1, ExternalIdentifier: 'הזמנה 5' })],
    ['a decline, not read whole', pagePayment({ ID: 1, ExternalIdentifier: null, Extra: 1 })],
  ])('a second version of our payment with %s', async (_, row) => {
    expect(await judge([row], true)).toMatchObject({ outcome: { status: 'unknown' }, complete: false });
  });
  it('a listing cut short', async () => {
    const short = envelope(listData([stranger({ Amount: 10 })], true));
    const found = await new SumitBilling({ companyId: 7, apiKey: 'test', fetch: faultFetch([reply(short)]).fetch }).findPaymentsByReference(REFERENCE, { from: new Date(OPENED_AT_MS), to: new Date(READ_AT_MS) });
    expect(found.ok && checkoutOutcome(found.value, AMOUNT)).toMatchObject({ status: 'unknown', reason: 'the listing is incomplete' });
  });
  it('a row dated outside the window asked for', async () => {
    expect(await judge([stranger({ Amount: 10, Date: '2001-01-01T00:00:00Z' })], false)).toMatchObject({ outcome: { status: 'unknown' }, complete: false });
  });
});

it('tells our reference in another form from another identifier', () => {
  for (const r of ['sc:A', ' SC:a ', '', ' ', 'sc:a\ufffd', '\u200fsc:a']) expect(isOtherReference(r, 'sc:a'), JSON.stringify(r)).toBe(false);
  for (const r of ['sc:b', 'sc: a', 'הזמנה', '😀', 'ſc:a']) expect(isOtherReference(r, 'sc:a'), r).toBe(true);
});

it('decides nothing without the total the page asked for', async () => {
  const billing = new SumitBilling({ companyId: 7, apiKey: 'test', fetch: faultFetch([reply(envelope(listData([])))]).fetch });
  const found = await billing.findPaymentsByReference(REFERENCE, { from: new Date(OPENED_AT_MS), to: new Date(READ_AT_MS) });
  if (!found.ok) throw new Error(found.error.message);
  for (const expected of [undefined, null, {}, { amountMinor: 1.5, currency: 'ILS' }, { amountMinor: 100 }, { amountMinor: 0, currency: 'ILS' }, { amountMinor: -1, currency: 'ILS' }, { amountMinor: 100, currency: '' }, { amountMinor: 100, currency: 'ils' }]) {
    expect(checkoutOutcome(found.value, expected as never), JSON.stringify(expected)).toMatchObject({ status: 'unknown' });
  }
});

it.each([
  ['a currency SUMIT pages do not take', { amountMinor: 100, currency: 'GBP' }],
  ['more than a page can ask for', { amountMinor: 10_000_000_001, currency: 'ILS' }],
])('a checkout in %s, left opening by a crash, still closes', async (_, total) => {
  const opened = openCheckout({
    app: 'sc', account: { provider: 'sumit', merchantAccount: '7' }, latest: null, nowMs: OPENED_AT_MS, validForMs: 60 * 60_000,
    order: { id: 'ord-1', kind: 'credits', subjectId: 'user-1', ...total, latePayment: 'grant', details: {} },
  });
  if (opened.status !== 'open') throw new Error('expected an open checkout');
  const billing = new SumitBilling({ companyId: 7, apiKey: 'test', fetch: faultFetch([reply(envelope(listData([])))]).fetch });
  const judge = await createSumitCheckoutProvider(billing, { now: () => READ_AT_MS }).observe([opened.checkout]);
  expect(decideCheckout(opened.checkout, await judge(opened.checkout), READ_AT_MS).checkout).toMatchObject({ state: 'closed', closedReason: 'unpaid' });
});
