import { expect, it } from 'vitest';
import { InMemoryPaymentsStorage } from '@nehorai/payments/core';
import { deliveryStories } from '../src/delivery-stories.js';

it('catches a redelivery overwriting a refunded hold', async () => {
  let run!: () => Promise<void>;
  deliveryStories(
    {
      name: 'broken',
      create: () => {
        const db = new InMemoryPaymentsStorage();
        const commit = db.commit.bind(db);
        db.commit = async (rows) => {
          // Simulate a worker saving its refusal separately after losing its lease.
          if (rows.some((r) => r.type === 'effect' && r.task.kind === 'fulfil' && r.result === 'blocked')) {
            const fact = await db.get('payment', 'sim:test:1');
            if (fact?.disposition.status === 'held' && fact.disposition.hold.resolution?.action === 'refunded') {
              fact.disposition.hold.resolution = null;
              await commit([{ ...fact, version: fact.version + 1 }]);
            }
          }
          return commit(rows);
        };
        return db;
      },
    },
    {
      describe: (_, fn) => fn(),
      it: (name, fn) => {
        if (name === 'a stale delivery cannot reopen a refunded hold') run = fn;
      },
    }
  );
  await expect(run()).rejects.toThrow('reopened refunded hold');
});
