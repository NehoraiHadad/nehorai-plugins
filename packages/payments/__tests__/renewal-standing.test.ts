import { describe, expect, it } from 'vitest';
import {
  RENEWAL_SETTLING_MS,
  readRenewalMoney,
  renewalStanding,
  type PaymentFact,
  type PendingPayment,
  type RenewalMoneyInFlight,
  type Subscriber,
  type Subscription,
} from '../src/core/index.js';

const END = Date.UTC(2027, 0, 10);
const ACCOUNT = { provider: 'sumit', merchantAccount: '7' };
const NONE: RenewalMoneyInFlight = { unjudged: [], held: [] };

const pending = (change: Partial<PendingPayment> = {}): RenewalMoneyInFlight => ({
  held: [],
  unjudged: [{ account: ACCOUNT, customerId: 'c', nextCheckAtMs: END + 1, firstSeenAtMs: END, ...change } as PendingPayment],
});
const heldFact = (change: Record<string, unknown> = {}): RenewalMoneyInFlight => ({
  unjudged: [],
  held: [
    {
      account: ACCOUNT,
      recordedAtMs: END,
      succeeded: true,
      payment: { paymentId: '1', amountMinor: 100, customerId: 'c' },
      disposition: { status: 'held', hold: { resolution: null } },
      subscription: null,
      ...change,
    } as unknown as PaymentFact,
  ],
});
const agreement = (readAtMs: number, unreadableSinceMs: number | null = null) => ({ order: null, agreement: { readAtMs, unreadableSinceMs, sales: [] } });

function standing(change: object, nowMs: number, money: RenewalMoneyInFlight | null) {
  const sub = { sequence: 2, status: 'live', stop: null, customerId: 'c', paidEndMs: END, order: { state: 'exists' }, ...change } as unknown as Subscription;
  return renewalStanding({ id: 'u', account: ACCOUNT, subscriptions: [sub] } as unknown as Subscriber, sub, nowMs, money);
}

describe('renewalStanding', () => {
  it.each([
    ['its last paid moment', {}, END, 'not_due'],
    ['the moment after', {}, END + 1, 'past_due'],
    ['stopped', { stop: { by: 'user' } }, END + 1, 'not_due'],
    ['ended', { status: 'ended' }, END + 1, 'not_due'],
    ['never paid', { paidEndMs: null }, END + 1, 'not_due'],
  ] as const)('%s', (_name, change, nowMs, expected) => {
    expect(standing(change, nowMs, NONE)).toBe(expected);
  });

  it.each([
    ['listed and not judged', pending(), 'undecided'],
    ['listed and judged', pending({ nextCheckAtMs: null }), 'past_due'],
    ['listed for another customer', pending({ customerId: 'other' }), 'past_due'],
    ['listed on another account', pending({ account: { ...ACCOUNT, merchantAccount: '8' } }), 'past_due'],
    ['listed before the paid time ended', pending({ firstSeenAtMs: END - 1 }), 'past_due'],
    ['held, naming only the customer', heldFact(), 'undecided'],
    ['held for this subscription', heldFact({ subscription: { subjectId: 'u', sequence: 2 } }), 'undecided'],
    ['held for an older subscription', heldFact({ subscription: { subjectId: 'u', sequence: 1 } }), 'past_due'],
    ['held and resolved', heldFact({ disposition: { status: 'held', hold: { resolution: {} } } }), 'past_due'],
    ['held but declined', heldFact({ succeeded: false }), 'past_due'],
    ['not all readable', null, 'undecided'],
  ] as const)('money %s', (_name, money, expected) => {
    expect(standing({}, END + 1, money)).toBe(expected);
  });

  it('asks an agreement itself, whatever the account shows', () => {
    const settled = END + RENEWAL_SETTLING_MS;
    expect(standing(agreement(settled - 1), settled, NONE)).toBe('undecided');
    expect(standing(agreement(settled, settled), settled, NONE)).toBe('undecided');
    expect(standing(agreement(settled), settled, null)).toBe('past_due');
  });
});

it('reads the money in flight only when all of it fits', async () => {
  const rows = (n: number) => async (...args: unknown[]) => Array(Math.min(n, args.at(-1) as number)).fill({});
  expect(await readRenewalMoney({ duePending: rows(2), openHolds: rows(0) } as never, 2)).toEqual({ unjudged: [{}, {}], held: [] });
  expect(await readRenewalMoney({ duePending: rows(3), openHolds: rows(0) } as never, 2)).toBeNull();
  expect(await readRenewalMoney({ duePending: rows(0), openHolds: rows(3) } as never, 2)).toBeNull();
});
