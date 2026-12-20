import { randomUUID } from 'node:crypto';
import { deleteApp, initializeApp } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import { expect, it } from 'vitest';
import { createFirestorePaymentsStorage } from '../src/index.js';

it.skipIf(!process.env.FIRESTORE_EMULATOR_HOST)('reads capture evidence and marks within the purchase transaction', async () => {
  const key = randomUUID();
  const app = initializeApp({ projectId: 'payments-firestore-test' }, key);
  const db = getFirestore(app);
  const storage = createFirestorePaymentsStorage(db, { collection: key });
  const account = { provider: 'paypal', merchantAccount: 'merchant' };
  const event = {
    type: 'providerEvent', version: 1, id: 'e', source: 'webhook', kind: 'dispute', eventType: 'CUSTOMER.DISPUTE.CREATED',
    account, captureIds: ['C', 'C2'], receivedAtMs: 50,
  } as const;
  const mark = { type: 'readMark', version: 1, id: 'r', account, orderId: 'O', checkoutId: 'a.1', openedAtMs: 40 } as const;
  try {
    expect(await storage.commit([{ ...event, captureIds: [...event.captureIds] }, mark])).toBe(true);
    await db.runTransaction(async (tx) => {
      const reader = storage.grantReader(tx);
      expect(await reader.openReadMarks(account, 'O')).toEqual([mark]);
      expect(await reader.eventsForOrder(account, 'O', 'C2')).toEqual([event]);
      expect(await reader.get('readMark', 'r')).toEqual(mark);
    });
  } finally {
    await deleteApp(app);
  }
}, 30000);
