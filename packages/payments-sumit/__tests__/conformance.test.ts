import { describe, it, expect } from 'vitest';
import { reply, runConformance, type Fault } from '@nehorai/payments-conformance';
import { SumitTokenPayments, mapPaymentStatus, mapRecurringStatus } from '../src/index.js';
import {
  PURCHASE_AMOUNT,
  businessError,
  chargeData,
  envelope,
  recurringChargeData,
  validRecurringPayment,
  paymentsListData,
  recurringItem,
  recurringListData,
  technicalError,
  validPayment,
} from './fixtures/sumit-token.js';

const client = (fetch: typeof globalThis.fetch) => new SumitTokenPayments({ companyId: 1, apiKey: 'k', fetch });
const purchase = {
  reference: 'sc:op-1',
  customer: { externalIdentifier: 'u-1', name: 'Dana' },
  card: { token: 't', expirationMonth: 1, expirationYear: 2030 },
  amount: PURCHASE_AMOUNT,
  item: { name: 'x' },
};
const window = { from: new Date('2026-12-01T00:00:00Z'), to: new Date('2026-12-02T00:00:00Z') };

/**
 * SUMIT's own faults. A 4xx other than 401/403 and a 429 are `unknown_outcome` for a mutation:
 * SUMIT documents no status code that guarantees nothing was applied.
 */
/**
 * Data that is a success for one money call each (checked below): a valid payment of exactly the
 * purchase amount, and for the standing order one created item. Each answer has only the fields
 * its endpoint's schema has, so one body cannot be a success for both. Only the envelope
 * (Status, HTTP status) may turn it into a failure.
 */
const successLooking = { 'a charge': chargeData(), 'a standing order': recurringChargeData(validRecurringPayment, [500000001]) };
const forEachSuccess = (make: (label: string, data: unknown) => Fault[]): Fault[] =>
  Object.entries(successLooking).flatMap(([label, data]) => make(label, data));

const sumitFaults: Fault[] = [
  ...forEachSuccess((label, data) => [{ name: `TechnicalError carrying success-looking Data for ${label}`, reply: reply({ ...technicalError(), Data: data }), mutation: 'unknown_outcome', read: 'unavailable' }]),
  // SUMIT does not document that a BusinessError means nothing was applied: on a money call it is
  // unknown_outcome. A read changes nothing, so there it is the provider's refusal.
  ...forEachSuccess((label, data) => [{ name: `BusinessError carrying success-looking Data for ${label}`, reply: reply({ ...businessError(), Data: data }), mutation: 'unknown_outcome', read: 'rejected' }]),
  ...forEachSuccess((label, data) => [{ name: `unrecognized Status carrying success-looking Data for ${label}`, reply: reply({ Status: 'Pending', Data: data }), mutation: 'unknown_outcome', read: 'unavailable' }]),
  { name: 'BusinessError', reply: reply(businessError()), mutation: 'unknown_outcome', read: 'rejected' },
  { name: 'BusinessError as a name', reply: reply({ ...businessError(), Status: 'BusinessError' }), mutation: 'unknown_outcome', read: 'rejected' },
  { name: 'BusinessError with empty Data', reply: reply({ ...businessError(), Data: {} }), mutation: 'unknown_outcome', read: 'rejected' },
  { name: 'TechnicalError', reply: reply(technicalError()), mutation: 'unknown_outcome', read: 'unavailable' },
  { name: 'an unrecognized Status', reply: reply({ Status: 7, Data: null }), mutation: 'unknown_outcome', read: 'unavailable' },
  { name: 'no Status', reply: reply({ Data: {} }), mutation: 'unknown_outcome', read: 'unavailable' },
  { name: 'Success with Data null', reply: reply(envelope(null)), mutation: 'unknown_outcome', read: 'unavailable' },
  { name: 'HTTP 400', reply: reply('Bad Request', 400), mutation: 'unknown_outcome', read: 'unavailable' },
  // Only HTTP 200 is a final answer (the only response the swagger documents): a success body
  // under any other status decides nothing.
  ...forEachSuccess((label, data) => [{ name: `HTTP 202 with a success body for ${label}`, reply: reply(envelope(data), 202), mutation: 'unknown_outcome', read: 'unavailable' }]),
  ...forEachSuccess((label, data) => [{ name: `HTTP 206 with a success body for ${label}`, reply: reply(envelope(data), 206), mutation: 'unknown_outcome', read: 'unavailable' }]),
  ...forEachSuccess((label, data) => [{ name: `HTTP 500 with a success body for ${label}`, reply: reply(envelope(data), 500), mutation: 'unknown_outcome', read: 'unavailable' }]),
  ...forEachSuccess((label, data) => [{ name: `HTTP 404 with a success body for ${label}`, reply: reply(envelope(data), 404), mutation: 'unknown_outcome', read: 'unavailable' }]),
  { name: 'HTTP 404', reply: reply('Not Found', 404), mutation: 'unknown_outcome', read: 'unavailable' },
  { name: 'HTTP 429', reply: reply('Too Many Requests', 429), mutation: 'unknown_outcome', read: 'unavailable' },
];

runConformance(
  {
    name: 'SUMIT token payments',
    providerFaults: sumitFaults,
    mutations: {
      chargeWithToken: (f) => client(f).chargeWithToken(purchase),
      subscribeWithToken: (f) => client(f).subscribeWithToken(purchase),
    },
    reads: {
      beginTokenize: (f) => client(f).beginTokenize({ identifier: 'sc:op-1', redirectUrl: 'https://app.test/r' }),
      findPaymentByReference: (f) => client(f).findPaymentByReference('sc:op-1', window),
      findRecurringByReference: (f) => client(f).findRecurringByReference('sc:op-1', { externalIdentifier: 'u-1' }),
    },
    recurringStatus: {
      map: mapRecurringStatus,
      // swagger RecurringCustomerItemStatus, as numbers and as names
      documented: [
        [0, 'active'],
        ['Active', 'active'],
        [1, 'canceled'],
        ['Cancelled', 'canceled'],
        [3, 'blocked'],
        ['DisabledFailedBillingPayment', 'blocked'],
        [9, 'ended'],
        ['FinishedExpired', 'ended'],
        [11, 'in_dunning'],
        ['GracePeriod', 'in_dunning'],
        [12, 'pending_first_payment'],
        ['PendingForFirstPayment', 'pending_first_payment'],
        [13, 'canceled'],
        ['CancelledByCustomer', 'canceled'],
        [14, 'in_dunning'],
        ['PendingRetry', 'in_dunning'],
      ],
    },
    paymentStatus: {
      map: mapPaymentStatus,
      documented: [
        [true, 'succeeded'],
        [false, 'failed'],
      ],
    },
    lookups: {
      findPaymentByReference: {
        call: (f) => client(f).findPaymentByReference('sc:op-1', { ...window, maxPages: 2 }),
        idOf: (p) => (p as { paymentId: string }).paymentId,
        scenarios: [
          { name: 'a complete empty listing', replies: [reply(envelope(paymentsListData([], false)))], expect: { status: 'proven_absent', calls: 1 } },
          {
            name: 'a page that promises more but has no rows',
            replies: [reply(envelope(paymentsListData([], true))), reply(envelope(paymentsListData([], false)))],
            expect: { status: 'unknown', candidateIds: [], calls: 1 },
            incomplete: true,
          },
          {
            name: 'a payment of the same amount: no payment field proves it ours',
            replies: [reply(envelope(paymentsListData([validPayment], false)))],
            expect: { status: 'unknown', candidateIds: ['900000001'], calls: 1 },
          },
          {
            name: 'a payment of another amount and customer: nothing verified rules it out',
            replies: [reply(envelope(paymentsListData([{ ...validPayment, Amount: 12, CustomerID: 9 }], false)))],
            expect: { status: 'unknown', candidateIds: ['900000001'], calls: 1 },
          },
          {
            name: 'a payment whose ExternalIdentifier is our reference: the field is not in the schema',
            replies: [reply(envelope(paymentsListData([{ ...validPayment, ExternalIdentifier: 'sc:op-1' }], false)))],
            expect: { status: 'unknown', candidateIds: ['900000001'], calls: 1 },
          },
          {
            name: 'payments across two pages',
            replies: [
              reply(envelope(paymentsListData([{ ...validPayment, ID: 1 }], true))),
              reply(envelope(paymentsListData([{ ...validPayment, ID: 2 }], false))),
            ],
            expect: { status: 'unknown', candidateIds: ['1', '2'], calls: 2 },
          },
          {
            name: 'the request cap is hit',
            replies: [reply(envelope(paymentsListData([{ ...validPayment, ID: 1 }], true))), reply(envelope(paymentsListData([{ ...validPayment, ID: 2 }], true)))],
            expect: { status: 'unknown', candidateIds: ['1', '2'], calls: 2 },
            incomplete: true,
          },
          { name: 'HasNextPage missing', replies: [reply(envelope({ Payments: [] }))], expect: { status: 'unknown', candidateIds: [], calls: 1 }, incomplete: true },
          {
            name: 'HasNextPage not a boolean',
            replies: [reply(envelope(paymentsListData([], 'false')))],
            expect: { status: 'unknown', candidateIds: [], calls: 1 },
            incomplete: true,
          },
          {
            name: 'an unreadable row',
            replies: [reply(envelope(paymentsListData([{ ID: null }], false)))],
            expect: { status: 'unknown', candidateIds: [], calls: 1 },
            incomplete: true,
          },
        ],
      },
      findRecurringByReference: {
        call: (f) => client(f).findRecurringByReference('sc:sub:op-1', { id: '1' }),
        idOf: (i) => (i as { recurringItemId: string }).recurringItemId,
        scenarios: [
          { name: 'no items', replies: [reply(envelope(recurringListData([])))], expect: { status: 'proven_absent', calls: 1 } },
          { name: 'our item', replies: [reply(envelope(recurringListData([recurringItem()])))], expect: { status: 'found', id: '500000001', calls: 1 } },
          {
            name: 'our item and another description: SUMIT is not verified to keep descriptions',
            replies: [reply(envelope(recurringListData([recurringItem(), recurringItem({ ID: 2, Description: 'other' })])))],
            expect: { status: 'unknown', candidateIds: ['2', '500000001'], calls: 1 },
          },
          {
            name: 'our item second in the listing, after an undescribed one',
            replies: [reply(envelope(recurringListData([recurringItem({ ID: 7, Description: null }), recurringItem({ ID: 8, Description: 'sc:sub:op-1' })])))],
            expect: { status: 'unknown', candidateIds: ['7', '8'], calls: 1 },
          },
          {
            name: 'our item alone, second id',
            replies: [reply(envelope(recurringListData([recurringItem({ ID: 8 })])))],
            expect: { status: 'found', id: '8', calls: 1 },
          },
          {
            name: 'one id listed twice',
            replies: [reply(envelope(recurringListData([recurringItem(), recurringItem({ Status: 1 })])))],
            expect: { status: 'unknown', candidateIds: ['500000001', '500000001'], calls: 1 },
          },
          {
            name: 'only another description: the echo is not shown',
            replies: [reply(envelope(recurringListData([recurringItem({ ID: 2, Description: 'other' })])))],
            expect: { status: 'unknown', candidateIds: ['2'], calls: 1 },
          },
          {
            name: 'an unreadable item',
            replies: [reply(envelope(recurringListData([{ ID: 'x' }])))],
            expect: { status: 'unknown', candidateIds: [], calls: 1 },
            incomplete: true,
          },
          {
            name: 'our item next to an unreadable one',
            replies: [reply(envelope(recurringListData([recurringItem(), { ID: 'x' }])))],
            expect: { status: 'unknown', candidateIds: ['500000001'], calls: 1 },
            incomplete: true,
          },
          {
            name: 'our item next to one without a description',
            replies: [reply(envelope(recurringListData([recurringItem(), { ID: 5, Status: 0 }])))],
            expect: { status: 'unknown', candidateIds: ['500000001', '5'], calls: 1 },
          },
          {
            name: 'two items carry our reference',
            replies: [reply(envelope(recurringListData([recurringItem(), recurringItem({ ID: 500000002 })])))],
            expect: { status: 'unknown', candidateIds: ['500000001', '500000002'], calls: 1 },
          },
        ],
      },
    },
  },
  { describe, it, expect }
);

// The fixtures above must be successes when the envelope is fine, or a fault test could pass
// for the wrong reason (a payment the adapter refuses anyway).
describe('SUMIT conformance fixtures', () => {
  it('success-looking Data is a success under Status 0, each for its own money call', async () => {
    const answer = (data: unknown) => (async () => new Response(JSON.stringify(envelope(data)))) as unknown as typeof fetch;
    expect(await client(answer(successLooking['a charge'])).chargeWithToken(purchase)).toMatchObject({ ok: true });
    expect(await client(answer(successLooking['a standing order'])).subscribeWithToken(purchase)).toMatchObject({ ok: true });
    // Each body is a success only for its own endpoint: the other's schema does not have all its fields.
    expect(await client(answer(successLooking['a charge'])).subscribeWithToken(purchase)).toMatchObject({ ok: false, error: { kind: 'unknown_outcome' } });
    expect(await client(answer(successLooking['a standing order'])).chargeWithToken(purchase)).toMatchObject({ ok: false, error: { kind: 'unknown_outcome' } });
  });
});
