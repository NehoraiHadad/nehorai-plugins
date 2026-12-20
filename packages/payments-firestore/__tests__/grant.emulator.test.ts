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

it.skipIf(!process.env.FIRESTORE_EMULATOR_HOST)(
  'retries canGrant after an outside event wins before the credit write',
  async () => {
    const { createPayments } = await import('@nehorai/payments/core');
    const key = randomUUID();
    const app = initializeApp({ projectId: 'payments-firestore-test' }, key);
    const db = getFirestore(app);
    const storage = createFirestorePaymentsStorage(db, { collection: key });
    const account = { provider: 'paypal', merchantAccount: 'merchant' };
    const amount = { amountMinor: 500, currency: 'ILS' };
    const runtime = createPayments({
      app: 'shop',
      storage,
      refunds: { async reversed() {} },
      handlers: { async fulfil() {}, async alert() {} },
      provider: {
        account,
        capabilities: { manualOnly: true, webhookId: 'WH' },
        async openPage(c) {
          return {
            ok: true,
            value: { url: 'https://pay', providerOrderId: 'O', ...amount, expiresAtMs: c.page.expiresAtMs },
          };
        },
        async prepareCapture() {
          return {};
        },
        async observe() {
          return async () => ({
            status: 'read',
            complete: true,
            readAtMs: Date.now(),
            payments: [
              {
                payment: {
                  paymentId: 'C',
                  ...amount,
                  customerId: null,
                  date: null,
                  documentId: null,
                  paymentMethodId: null,
                },
                shown: 'succeeded',
              },
            ],
          });
        },
      },
    });
    try {
      await runtime.startCheckout({
        account,
        order: { ...amount, id: 'a', subjectId: 'buyer', kind: 'credit_pack', latePayment: 'grant', details: {} },
        page: {},
        validForMs: 3600000,
      });
      await runtime.settle('a.1');
      const grant = db.collection(key).doc('purchase');
      const checks: boolean[] = [];
      let committed = false;
      async function insertOutside() {
        committed = await storage.commit([
          {
            type: 'providerEvent',
            version: 1,
            id: 'e',
            account,
            captureId: 'C',
            source: 'webhook',
            kind: 'refund',
            eventType: 'PAYMENT.REFUND.PENDING',
            receivedAtMs: Date.now(),
          },
        ]);
        expect(committed).toBe(true);
      }
      const answer = await db.runTransaction(async (tx) => {
        // A pessimistic range lock may abort the outside insert. Let the SDK retry
        // the callback, then finish the competing commit before acquiring new locks.
        if (checks.length && !committed) await insertOutside();
        const allowed = await runtime.canGrant('paypal:merchant:C', storage.grantReader(tx));
        checks.push(allowed);
        if (checks.length === 1) await insertOutside();
        if (allowed) tx.create(grant, { credits: 10 });
        return allowed;
      });
      expect(committed).toBe(true);
      expect(checks).toEqual([true, false]);
      expect(answer).toBe(false);
      expect((await grant.get()).exists).toBe(false);
    } finally {
      await deleteApp(app);
    }
  },
  60000
);
