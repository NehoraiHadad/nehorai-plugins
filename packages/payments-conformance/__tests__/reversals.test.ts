import { it, expect } from 'vitest';
import { InMemoryPaymentsStorage } from '@nehorai/payments/core';
import { ReversalWorld, reversalStories } from '../src/reversal-stories.js';

async function catches(name: string, change: (w: ReversalWorld) => void, why: string) {
  let run!: () => Promise<void>;
  reversalStories(
    { name: 'broken', create: () => new InMemoryPaymentsStorage() },
    {
      describe: (_, fn) => fn(),
      it: (title, fn) => {
        if (title === name) run = fn;
      },
    },
    (db) => {
      const w = new ReversalWorld(db);
      change(w);
      return w;
    }
  );
  await expect(run()).rejects.toThrow(why);
}

it('catches an omitted reservation', () =>
  catches(
    'two reservations for the last balance',
    (w) => {
      const commit = w.storage.commit.bind(w.storage);
      w.storage.commit = (rows) => commit(rows.map((r) => (r.type === 'payment' ? { ...r, reservedMinor: 0 } : r)));
    },
    'missing reservation'
  ));

it('catches missing proof uniqueness', () =>
  catches(
    'two operators present the same evidence',
    (w) => {
      const commit = w.storage.commit.bind(w.storage);
      w.storage.commit = (rows) => commit(rows.filter((r) => r.type !== 'reversalClaim'));
    },
    'reused evidence'
  ));

it('catches an app granting after recovery', () =>
  catches(
    'a stale period grant after reversal',
    (w) => {
      w.revoked.has = () => false;
    },
    'stale grant'
  ));
