import { describe, it, expect } from 'vitest';
import { reply, runConformance, type Fault } from '@nehorai/payments-conformance';
import { SumitTokenPayments, mapPaymentStatus, mapRecurringStatus } from '../src/index.js';
import {
  businessError,
  envelope,
  paymentsListData,
  recurringChargeData,
  technicalError,
  validPayment,
} from './fixtures/sumit-token.js';

const client = (fetch: typeof globalThis.fetch) => new SumitTokenPayments({ companyId: 1, apiKey: 'k', fetch });
const purchase = {
  reference: 'sc:op-1',
  customer: { externalIdentifier: 'u-1', name: 'Dana' },
  card: { token: 't', expirationMonth: 1, expirationYear: 2030 },
  amount: { amountMinor: 100, currency: 'ILS' as const },
  item: { name: 'x' },
  vatIncluded: true,
};
const window = { from: new Date('2026-12-01T00:00:00Z'), to: new Date('2026-12-02T00:00:00Z') };

/**
 * SUMIT's own faults. A 4xx other than 401/403 and a 429 are `unknown_outcome` for a mutation:
 * SUMIT documents no status code that guarantees nothing was applied.
 */
/** Data that would be a success for every method here: only the envelope Status may decide. */
const successLookingData = {
  RedirectURL: 'https://pay.sumit.co.il/x',
  Payment: validPayment,
  RecurringCustomerItemIDs: [500000001],
  Payments: [],
  HasNextPage: false,
  RecurringItems: [],
};

const sumitFaults: Fault[] = [
  { name: 'TechnicalError carrying success-looking Data', reply: reply({ ...technicalError(), Data: successLookingData }), mutation: 'unknown_outcome', read: 'unavailable' },
  { name: 'BusinessError carrying success-looking Data', reply: reply({ ...businessError(), Data: successLookingData }), mutation: 'rejected', read: 'rejected' },
  { name: 'unrecognized Status carrying success-looking Data', reply: reply({ Status: 'Pending', Data: successLookingData }), mutation: 'unknown_outcome', read: 'unavailable' },
  { name: 'BusinessError', reply: reply(businessError()), mutation: 'rejected', read: 'rejected' },
  { name: 'BusinessError as a name', reply: reply({ ...businessError(), Status: 'BusinessError' }), mutation: 'rejected', read: 'rejected' },
  { name: 'TechnicalError', reply: reply(technicalError()), mutation: 'unknown_outcome', read: 'unavailable' },
  { name: 'an unrecognized Status', reply: reply({ Status: 7, Data: null }), mutation: 'unknown_outcome', read: 'unavailable' },
  { name: 'no Status', reply: reply({ Data: {} }), mutation: 'unknown_outcome', read: 'unavailable' },
  { name: 'Success with Data null', reply: reply(envelope(null)), mutation: 'unknown_outcome', read: 'unavailable' },
  { name: 'HTTP 400', reply: reply('Bad Request', 400), mutation: 'unknown_outcome', read: 'unavailable' },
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
        incomplete: [
          { name: 'the page cap is hit', replies: [reply(envelope(paymentsListData([], true))), reply(envelope(paymentsListData([], true)))] },
          { name: 'HasNextPage missing', replies: [reply(envelope({ Payments: [] }))] },
          { name: 'HasNextPage not a boolean', replies: [reply(envelope(paymentsListData([], 'false')))] },
          { name: 'an unreadable row', replies: [reply(envelope(paymentsListData([{ ID: null }], false)))] },
          {
            name: 'an unreferenced payment in the window',
            replies: [reply(envelope(paymentsListData([validPayment], false)))],
          },
        ],
      },
      findRecurringByReference: {
        call: (f) => client(f).findRecurringByReference('sc:op-1', { id: '1' }),
        incomplete: [
          { name: 'an unreadable item', replies: [reply(envelope({ RecurringItems: [{ ID: 'x' }] }))] },
          { name: 'an item without a description', replies: [reply(envelope({ RecurringItems: [{ ID: 5, Status: 0 }] }))] },
        ],
      },
    },
  },
  { describe, it, expect }
);

// A subscribe whose first payment is fine but whose standing-order ids are missing must not be
// reported as success: it is the same lost-result case as a timeout.
describe('SUMIT subscribe without standing-order ids', () => {
  it('is unknown_outcome', async () => {
    const f = (async () => new Response(JSON.stringify(envelope(recurringChargeData(validPayment, null))))) as unknown as typeof fetch;
    expect(await client(f).subscribeWithToken(purchase)).toMatchObject({ ok: false, error: { kind: 'unknown_outcome' } });
  });
});
