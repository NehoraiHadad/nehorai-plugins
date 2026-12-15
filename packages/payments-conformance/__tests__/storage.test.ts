/**
 * The storage suite on the in-memory storage, and proof that the suite catches a storage that
 * breaks one promise.
 */
import { describe, expect, it } from 'vitest';
import { InMemoryPaymentsStorage, type PaymentsRecord, type SubscriptionStorage, type ReversalStorage } from '@nehorai/payments/core';
import { runPaymentsStorageSuite } from '../src/storage.js';

runPaymentsStorageSuite({ name: 'in memory', create: () => new InMemoryPaymentsStorage() }, { describe, it });

/** Runs the checks whose name starts with one of `names`; each must fail. */
async function expectCaught(create: () => SubscriptionStorage & ReversalStorage, names: string[]): Promise<void> {
  const tests: Array<[string, () => Promise<void>]> = [];
  runPaymentsStorageSuite({ name: 'broken', create }, { describe: (_name, fn) => fn(), it: (name, fn) => void tests.push([name, fn]) });
  for (const start of names) {
    const [, check] = tests.find(([name]) => name.startsWith(start))!;
    await expect(check(), start).rejects.toThrow();
  }
}

/** Commits through `write`, which reaches the good storage underneath. */
const breaking = (write: (good: InMemoryPaymentsStorage, records: readonly PaymentsRecord[]) => Promise<boolean>) => () => {
  const good = new InMemoryPaymentsStorage();
  return new Proxy(good, {
    get(_target, name) {
      if (name === 'commit') return (records: readonly PaymentsRecord[]) => write(good, records);
      const member = good[name as keyof InMemoryPaymentsStorage];
      return typeof member === 'function' ? member.bind(good) : member;
    },
  });
};

/** Writes the records whatever version is stored. */
async function force(good: InMemoryPaymentsStorage, records: readonly PaymentsRecord[]): Promise<boolean> {
  for (;;) {
    const stored = await Promise.all(records.map((r) => good.get(r.type, r.id)));
    if (await good.commit(records.map((r, i) => ({ ...r, version: (stored[i]?.version ?? 0) + 1 })))) return true;
  }
}

describe('the suite catches', { timeout: 120_000 }, () => {
  it('a storage that lets the last writer win', async () => {
    const overwrite = breaking(force);
    await expectCaught(overwrite, ['lets exactly one of many', 'the buyer pays twice', 'the buyer pays while the order is canceled', 'two requests open']);
  });

  it('a storage that writes part of a commit', async () => {
    const piecemeal = breaking(async (good, records) => {
      const results = [];
      for (const record of records) results.push(await good.commit([record]));
      return results.every(Boolean);
    });
    await expectCaught(piecemeal, ['writes all records or none']);
  });

  it('a storage that records one payment for two orders', async () => {
    const payments = breaking(async (good, records) => {
      return (await good.commit(records)) || good.commit(records.filter((r) => r.type !== 'payment' && r.type !== 'effect'));
    });
    await expectCaught(payments, ['one payment is listed under two orders']);
  });

  it('a storage that checks versions before it writes, in two steps', async () => {
    const racy = breaking(async (good, records) => {
      const current = await Promise.all(records.map((r) => good.get(r.type, r.id)));
      const stale = records.some((r, i) => (current[i]?.version ?? 0) !== r.version - 1);
      if (stale) return false;
      return force(good, records);
    });
    await expectCaught(racy, ['lets exactly one of many concurrent writers win']);
  });

  it('a storage whose queries or ids leave a record out', async () => {
    const without = (change: (good: InMemoryPaymentsStorage) => Partial<SubscriptionStorage>) => () => {
      const good = new InMemoryPaymentsStorage();
      return Object.assign(good, change(good));
    };
    const noRetries = without((good) => {
      const due = good.dueEffects.bind(good);
      return { dueEffects: async (now, limit) => (await due(now, limit)).filter((e) => e.lastError === null) };
    });
    await expectCaught(noRetries, ['lists due effects']);
    const noLateWatch = without((good) => {
      const due = good.dueCheckouts.bind(good);
      return { dueCheckouts: async (now, limit) => (await due(now, limit)).filter((c) => c.nextCheckAtMs! < c.page.expiresAtMs + 2 * 86_400_000) };
    });
    await expectCaught(noLateWatch, ['lists due checkouts', 'return page, webhook and sweep']);
    const sticky = without((good) => {
      const commit = good.commit.bind(good);
      return {
        commit: async (records) => {
          const before = await Promise.all(records.map((r) => good.get(r.type, r.id)));
          return commit(records.map((r, i) => (r.type === 'checkout' ? { ...r, lastReadComplete: r.lastReadComplete || (before[i] as typeof r | null)?.lastReadComplete === true } : r)));
        },
      };
    });
    await expectCaught(sticky, ['a change replaces every field']);
    const lowerCase = without((good) => {
      const [commit, get] = [good.commit.bind(good), good.get.bind(good)];
      return { commit: (records) => commit(records.map((r) => ({ ...r, id: r.id.toLowerCase() }))), get: (type, id) => get(type, id.toLowerCase()) };
    });
    await expectCaught(lowerCase, ['takes ids as they are']);
    const firstCustomerOnly = without((good) => {
      const find = good.subscribersByCustomer.bind(good);
      return { subscribersByCustomer: async (account, id) => (await find(account, id)).filter((s) => s.subscriptions[0]?.customerId === id) };
    });
    await expectCaught(firstCustomerOnly, ['finds subscribers by customer']);
    const strictlyBefore = without((good) => {
      const [subscribers, pending] = [good.dueSubscribers.bind(good), good.duePending.bind(good)];
      return {
        dueSubscribers: (now, limit) => subscribers(now - 1, limit),
        duePending: (now, limit) => pending(now - 1, limit),
      };
    });
    await expectCaught(strictlyBefore, ['lists due subscribers', 'lists due pending payments']);
  });
});
