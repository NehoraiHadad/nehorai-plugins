import { describe, it, expect } from 'vitest';
import type { Lookup } from '@nehorai/payments';
import { reply, runConformance, type Fault } from '@nehorai/payments-conformance';
import { SumitBilling, checkoutOutcome, mapRecurringStatus, type SumitBillingPayment } from '../src/index.js';
import {
  AMOUNT,
  CUSTOMER_ID,
  METHOD_ID,
  REFERENCE,
  businessError,
  envelope,
  laterStartData,
  listData,
  listedForm,
  pagePayment,
  recurringItem,
  recurringListData,
  standingOrderPayment,
  technicalError,
  validPagePayment,
} from './fixtures/sumit-billing.js';
import { liveBeginRedirect } from './fixtures/sumit-live.js';

const client = (fetch: typeof globalThis.fetch) => new SumitBilling({ companyId: 1, apiKey: 'k', fetch });
/** A first charge always ahead of today, so the fixture does not expire. */
const AHEAD = new Date(Date.now() + 40 * 86_400_000).toISOString().slice(0, 10);
const subscription = {
  reference: 'sc:sub-1',
  customerId: CUSTOMER_ID,
  paymentMethodId: METHOD_ID,
  amount: AMOUNT,
  item: { name: 'Monthly plan' },
  dateStart: AHEAD,
};
const cancel = { customerId: CUSTOMER_ID, recurringItemId: '2756991001' };
const checkout = {
  reference: REFERENCE,
  customer: { externalIdentifier: 'u-1', name: 'Dana' },
  items: [{ name: 'Credits', unitAmountMinor: 100 }],
  currency: 'ILS' as const,
  redirectUrl: 'https://app.test/return',
  expirationHours: 240,
  saveCard: true,
};
const window = { from: new Date('2026-12-14T00:00:00Z'), to: new Date('2026-12-16T00:00:00Z') };

/**
 * Data that is a success for each mutation (checked below). Only the envelope (Status, HTTP
 * status) may turn it into a failure.
 */
const successLooking: Record<string, unknown> = { 'a standing order': laterStartData(), 'a cancel': {} };
const forEachSuccess = (make: (label: string, data: unknown) => Fault[]): Fault[] => Object.entries(successLooking).flatMap(([label, data]) => make(label, data));
const deep = (n: number) => '['.repeat(n) + ']'.repeat(n);

/**
 * SUMIT's own faults. A 4xx other than 401/403 and a 429 are `unknown_outcome` for a mutation:
 * SUMIT documents no status code that guarantees nothing was applied.
 */
const sumitFaults: Fault[] = [
  ...forEachSuccess((label, data) => [{ name: `TechnicalError carrying success-looking Data for ${label}`, reply: reply({ ...technicalError(), Data: data }), mutation: 'unknown_outcome', read: 'unavailable' }]),
  // SUMIT does not document that a BusinessError means nothing was applied: on a mutation it is
  // unknown_outcome. A read changes nothing, so there it is the provider's refusal.
  ...forEachSuccess((label, data) => [{ name: `BusinessError carrying success-looking Data for ${label}`, reply: reply({ ...businessError(), Data: data }), mutation: 'unknown_outcome', read: 'rejected' }]),
  ...forEachSuccess((label, data) => [{ name: `Status as a name carrying success-looking Data for ${label}`, reply: reply({ ...envelope(data), Status: 'Success' }), mutation: 'unknown_outcome', read: 'unavailable' }]),
  ...forEachSuccess((label, data) => [{ name: `Status as a string carrying success-looking Data for ${label}`, reply: reply({ ...envelope(data), Status: '0' }), mutation: 'unknown_outcome', read: 'unavailable' }]),
  ...forEachSuccess((label, data) => [{ name: `Status 0.0 carrying success-looking Data for ${label}`, reply: reply(JSON.stringify(envelope(data)).replace('"Status":0', '"Status":0.0')), mutation: 'unknown_outcome', read: 'unavailable' }]),
  ...forEachSuccess((label, data) => [{ name: `an envelope with a field the swagger does not have, for ${label}`, reply: reply({ ...envelope(data), Error: 'x' }), mutation: 'unknown_outcome', read: 'unavailable' }]),
  ...forEachSuccess((label, data) => [{ name: `Status named twice, the last one Success, for ${label}`, reply: reply(`{"Status":2,${JSON.stringify(envelope(data)).slice(1)}`), mutation: 'unknown_outcome', read: 'unavailable' }]),
  ...forEachSuccess((label, data) => [{ name: `Success with an error message, for ${label}`, reply: reply({ ...envelope(data), TechnicalErrorDetails: 'partial' }), mutation: 'unknown_outcome', read: 'unavailable' }]),
  ...forEachSuccess((label, data) => [{ name: `an error message that is not text, for ${label}`, reply: reply({ ...envelope(data), UserErrorMessage: { x: 1 } }), mutation: 'unknown_outcome', read: 'unavailable' }]),
  { name: 'BusinessError', reply: reply(businessError()), mutation: 'unknown_outcome', read: 'rejected' },
  { name: 'BusinessError with empty Data', reply: reply({ ...businessError(), Data: {} }), mutation: 'unknown_outcome', read: 'rejected' },
  { name: 'TechnicalError', reply: reply(technicalError()), mutation: 'unknown_outcome', read: 'unavailable' },
  { name: 'an unrecognized Status', reply: reply({ Status: 7, Data: null }), mutation: 'unknown_outcome', read: 'unavailable' },
  { name: 'no Status', reply: reply({ Data: {} }), mutation: 'unknown_outcome', read: 'unavailable' },
  { name: 'HTTP 400', reply: reply('Bad Request', 400), mutation: 'unknown_outcome', read: 'unavailable' },
  // Only HTTP 200 is a final answer (the only response the swagger documents).
  ...forEachSuccess((label, data) => [{ name: `HTTP 202 with a success body for ${label}`, reply: reply(envelope(data), 202), mutation: 'unknown_outcome', read: 'unavailable' }]),
  ...forEachSuccess((label, data) => [{ name: `HTTP 500 with a success body for ${label}`, reply: reply(envelope(data), 500), mutation: 'unknown_outcome', read: 'unavailable' }]),
  ...forEachSuccess((label, data) => [{ name: `HTTP 404 with a success body for ${label}`, reply: reply(envelope(data), 404), mutation: 'unknown_outcome', read: 'unavailable' }]),
  { name: 'HTTP 404', reply: reply('Not Found', 404), mutation: 'unknown_outcome', read: 'unavailable' },
  { name: 'HTTP 429', reply: reply('Too Many Requests', 429), mutation: 'unknown_outcome', read: 'unavailable' },
  // Valid JSON nested far deeper than any call stack: read without throwing, and unclear.
  { name: 'Data nested 1 000 000 deep', reply: reply(`{"Status":0,"UserErrorMessage":null,"TechnicalErrorDetails":null,"Data":${deep(1_000_000)}}`), mutation: 'unknown_outcome', read: 'unavailable' },
];

/** The checkout's payments as a core lookup: paid → found, not_paid → proven_absent, else unknown. */
async function checkoutLookup(f: typeof fetch, maxPages = 2) {
  const r = await client(f).findPaymentsByReference(REFERENCE, { ...window, maxPages });
  if (!r.ok) return r;
  const o = checkoutOutcome(r.value, AMOUNT);
  let value: Lookup<SumitBillingPayment>;
  if (o.status === 'paid') value = { status: 'found', value: o.payment };
  else if (o.status === 'not_paid') value = { status: 'proven_absent', listedFrom: o.listedFrom };
  else value = { status: 'unknown', reason: o.status, candidates: o.status === 'unknown' ? o.candidates : o.payments };
  return { ok: true as const, value };
}

const P = (id: number, changes: Record<string, unknown> = {}) => pagePayment({ ID: id, ...changes });
/** A valid payment as listed, and the payments/get answer that shows it whole. */
const V = (id: number, changes: Record<string, unknown> = {}) => listedForm(validPagePayment({ ID: id, ...changes }));
const whole = (id: number, changes: Record<string, unknown> = {}) => reply(envelope({ Payment: validPagePayment({ ID: id, ...changes }) }));
const others = (from: number) => Array.from({ length: 1000 }, (_, i) => P(from + i, { ExternalIdentifier: 'sc:other' }));

runConformance(
  {
    name: 'SUMIT billing',
    providerFaults: sumitFaults,
    mutations: {
      subscribeOnSavedMethod: (f) => client(f).subscribeOnSavedMethod(subscription),
      cancelRecurring: (f) => client(f).cancelRecurring(cancel),
    },
    reads: {
      beginCheckout: (f) => client(f).beginCheckout(checkout),
      getActivePaymentMethodId: (f) => client(f).getActivePaymentMethodId(CUSTOMER_ID),
      getCustomerPageUrl: (f) => client(f).getCustomerPageUrl(CUSTOMER_ID),
      getPayment: (f) => client(f).getPayment('2756977053'),
      findPaymentsByReference: (f) => client(f).findPaymentsByReference(REFERENCE, window),
      findRecurringByReference: (f) => client(f).findRecurringByReference('sc:sub-1', { id: CUSTOMER_ID }),
    },
    recurringStatus: {
      map: mapRecurringStatus,
      // swagger RecurringCustomerItemStatus: integers only
      documented: [
        [0, 'active'],
        [1, 'canceled'],
        [3, 'blocked'],
        [9, 'ended'],
        [11, 'in_dunning'],
        [12, 'pending_first_payment'],
        [13, 'canceled'],
        [14, 'in_dunning'],
      ],
    },
    lookups: {
      checkout: {
        call: (f) => checkoutLookup(f),
        idOf: (p) => (p as SumitBillingPayment).paymentId,
        scenarios: [
          { name: 'nothing in the window', replies: [reply(envelope(listData([])))], expect: { status: 'proven_absent', calls: 1 } },
          { name: 'only a declined attempt', replies: [reply(envelope(listData([P(1)])))], expect: { status: 'proven_absent', calls: 1 } },
          { name: 'one valid attempt of the amount', replies: [reply(envelope(listData([P(1), V(2)]))), whole(2)], expect: { status: 'found', id: '2', calls: 2 } },
          { name: 'another checkout paid', replies: [reply(envelope(listData([V(2, { ExternalIdentifier: 'sc:other' })])))], expect: { status: 'proven_absent', calls: 1 } },
          { name: 'a standing order billed', replies: [reply(envelope(listData([listedForm(standingOrderPayment())])))], expect: { status: 'proven_absent', calls: 1 } },
          {
            name: 'a valid payment with no reference may be ours',
            replies: [reply(envelope(listData([V(3, { ExternalIdentifier: null })])))],
            expect: { status: 'unknown', candidateIds: ['3'], calls: 1 },
          },
          { name: 'two valid attempts', replies: [reply(envelope(listData([V(1), V(2)]))), whole(1), whole(2)], expect: { status: 'unknown', candidateIds: ['1', '2'], calls: 3 } },
          { name: 'a valid attempt of another amount', replies: [reply(envelope(listData([V(1, { Amount: 2 })]))), whole(1, { Amount: 2 })], expect: { status: 'unknown', candidateIds: ['1'], calls: 2 } },
          { name: 'a full page, then the rest', replies: [reply(envelope(listData(others(10), true))), reply(envelope(listData([V(2)]))), whole(2)], expect: { status: 'found', id: '2', calls: 3 } },
          {
            name: 'the request cap is hit',
            replies: [reply(envelope(listData(others(10), true))), reply(envelope(listData(others(2000), true)))],
            expect: { status: 'unknown', candidateIds: [], calls: 2 },
            incomplete: true,
          },
          { name: 'a short page that promises more', replies: [reply(envelope(listData([V(2)], true))), whole(2)], expect: { status: 'unknown', candidateIds: ['2'], calls: 2 }, incomplete: true },
          { name: 'an unreadable row', replies: [reply(envelope(listData([{ ID: 'x' }])))], expect: { status: 'unknown', candidateIds: [], calls: 1 }, incomplete: true },
          {
            name: 'a row with a field the swagger does not have',
            replies: [reply(envelope(listData([P(1, { Extra: 1 })])))],
            expect: { status: 'unknown', candidateIds: [], calls: 1 },
            incomplete: true,
          },
        ],
      },
      findRecurringByReference: {
        call: (f) => client(f).findRecurringByReference('sc:sub-1', { id: CUSTOMER_ID }),
        idOf: (i) => String((i as { recurringItemId: string }).recurringItemId),
        scenarios: [
          { name: 'no items', replies: [reply(envelope(recurringListData([])))], expect: { status: 'proven_absent', calls: 1 } },
          { name: 'our item', replies: [reply(envelope(recurringListData([recurringItem(7, 'sc:sub-1')])))], expect: { status: 'found', id: '7', calls: 1 } },
          {
            name: 'our item among others',
            replies: [reply(envelope(recurringListData([recurringItem(8, 'other'), recurringItem(7, 'sc:sub-1'), recurringItem(9, null)])))],
            expect: { status: 'found', id: '7', calls: 1 },
          },
          {
            name: 'only another item: its description may have been edited in SUMIT',
            replies: [reply(envelope(recurringListData([recurringItem(8, 'other')])))],
            expect: { status: 'unknown', candidateIds: ['8'], calls: 1 },
          },
          {
            name: 'two items carry our reference',
            replies: [reply(envelope(recurringListData([recurringItem(7, 'sc:sub-1'), recurringItem(9, 'sc:sub-1')])))],
            expect: { status: 'unknown', candidateIds: ['7', '9'], calls: 1 },
          },
          {
            name: 'our item next to an unreadable one',
            replies: [reply(envelope(recurringListData([recurringItem(7, 'sc:sub-1'), { ID: 'x' }])))],
            expect: { status: 'unknown', candidateIds: ['7'], calls: 1 },
            incomplete: true,
          },
          {
            name: 'an item with a field the swagger does not have',
            replies: [reply(envelope(recurringListData([{ ...recurringItem(7, 'sc:sub-1'), Extra: 1 }])))],
            expect: { status: 'unknown', candidateIds: [], calls: 1 },
            incomplete: true,
          },
        ],
      },
    },
  },
  { describe, it, expect }
);

// The fixtures above must be successes when the envelope is fine, or a fault test could pass
// for the wrong reason.
describe('SUMIT conformance fixtures', () => {
  const answer = (body: unknown) => (async () => new Response(JSON.stringify(body))) as unknown as typeof fetch;
  it('success-looking Data is a success under Status 0', async () => {
    expect(await client(answer(envelope(successLooking['a standing order']))).subscribeOnSavedMethod(subscription)).toMatchObject({ ok: true });
    expect(await client(answer(envelope(successLooking['a cancel']))).cancelRecurring(cancel)).toMatchObject({ ok: true });
  });
  it('every read succeeds on a well-formed answer', async () => {
    expect(await client(answer(liveBeginRedirect)).beginCheckout(checkout)).toMatchObject({ ok: true });
    expect(await client(answer(envelope({ Payment: pagePayment({ ID: 2756977053 }) }))).getPayment('2756977053')).toMatchObject({ ok: true });
    expect(await client(answer(envelope(listData([])))).findPaymentsByReference(REFERENCE, window)).toMatchObject({ ok: true });
    expect(await client(answer(envelope(recurringListData([])))).findRecurringByReference('sc:sub-1', { id: CUSTOMER_ID })).toMatchObject({ ok: true });
  });
});
