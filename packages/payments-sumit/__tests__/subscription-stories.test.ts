import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { InMemoryPaymentsStorage, type RenewalRow, type SubscriptionStorage, type ReversalStorage } from '@nehorai/payments/core';
import { TRANSPORT_FAULTS } from '@nehorai/payments-conformance';
import { subscriptions, SubscriptionWorld } from '@nehorai/payments-conformance/subscriptions';
import { createSumitSubscriptionProvider, SumitBilling, SUMIT_BILLING_ENDPOINTS as paths } from '../src/index.js';
import { liveRecurringPaymentWhole } from './fixtures/sumit-live.js';

const answer = (Data: unknown) => Response.json({ Status: 0, Data, UserErrorMessage: null, TechnicalErrorDetails: null });

function price(minor: number) {
  const digits = String(minor).padStart(3, '0');
  return Number(digits.slice(0, -2) + '.' + digits.slice(-2));
}
function payment({ payment: p, recurringItemIds, reference, shown }: RenewalRow, whole = false) {
  const declined = shown === 'declined';
  return {
    ID: Number(p.paymentId),
    CustomerID: Number(p.customerId),
    Date: p.date,
    ValidPayment: !declined,
    Status: declined ? '004' : '000',
    Amount: price(p.amountMinor),
    Currency: 0,
    PaymentMethod: { Type: 1, ID: p.paymentMethodId ? Number(p.paymentMethodId) : null },
    ExternalIdentifier: reference,
    RecurringCustomerItemIDs: whole ? null : recurringItemIds.map(Number),
    AuthNumber: whole && shown === 'succeeded' ? liveRecurringPaymentWhole.AuthNumber : null,
    DocumentID: 0,
  };
}

function transport(w: SubscriptionWorld): typeof fetch {
  return async (url, init) => {
    const body = JSON.parse(await new Response(init!.body).text());
    switch (new URL(String(url)).pathname) {
      case paths.RECURRING_CHARGE: {
        const [line] = body.Items;
        const [major, fraction = ''] = String(line.UnitPrice).split('.');
        const result = await w.sumit.createOrder(
          {
            customerId: String(body.Customer.ID),
            paymentMethodId: String(body.PaymentMethod.ID),
            reference: line.Description,
            dateStart: line.Date_Start,
            quantity: line.Quantity,
            amountMinor: Number(major + fraction.padEnd(2, '0')),
            currency: line.Currency === 0 ? 'ILS' : 'unknown',
          },
          { name: line.Item.Name }
        );
        if (!result.ok) {
          if (result.error.kind === 'not_sent') {
            const fault = TRANSPORT_FAULTS.find((f) => f.mutation === 'not_sent')!.reply;
            if ('throws' in fault) throw fault.throws();
          }
          throw new Error('lost create answer');
        }
        return answer({
          CustomerID: body.Customer.ID,
          RecurringCustomerItemIDs: [Number(result.value.recurringItemId)],
          Payment: null,
          DocumentID: null,
        });
      }
      case paths.RECURRING_CANCEL: {
        const result = await w.sumit.cancelOrder(String(body.RecurringCustomerItemID), String(body.Customer.ID));
        if (!result.ok) throw new Error('lost cancel answer');
        return answer({});
      }
      case paths.RECURRING_LIST: {
        const result = await w.sumit.listOrders(String(body.Customer.ID));
        if (!result.ok) throw new Error('missing orders');
        return answer({
          RecurringItems: result.value.map((i) => ({
            ID: Number(i.id),
            Status: i.providerStatus,
            Description: i.description,
            Quantity: i.quantity,
            UnitPrice: i.amountMinor === null ? null : price(i.amountMinor),
            Item: { Currency: i.currency === null ? null : 0 },
            Date_Start: i.dateStart,
          })),
        });
      }
      case paths.LIST_PAYMENTS: {
        const result = await w.sumit.listPayments(Date.parse(body.Date_From), Date.parse(body.Date_To));
        if (!result.ok) throw new Error('missing payments');
        return answer({ Payments: result.value.items.map((row) => payment(row)), HasNextPage: !result.value.complete });
      }
      case paths.GET_PAYMENT: {
        const row = w.row(String(body.PaymentID));
        // A delayed detail read first fails. If still unclear on later days it lacks proof of approval.
        if (row.shown === 'unsure' && w.nowMs - Date.parse(row.payment.date!) < 86400000) return new Response('', { status: 503 });
        return answer({ Payment: payment(row, true) });
      }
      default:
        throw new Error('unexpected endpoint');
    }
  };
}

function world(storage: SubscriptionStorage & ReversalStorage) {
  const w = new SubscriptionWorld(storage);

  const billing = new SumitBilling({ companyId: 7, apiKey: 'test', fetch: transport(w) });
  const provider = createSumitSubscriptionProvider(billing);
  w.provider = {
    ...provider,
    createOrder(terms, item) {
      vi.setSystemTime(w.nowMs);
      return provider.createOrder(terms, item);
    },
  };
  return w;
}
beforeAll(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
});
afterAll(() => {
  vi.useRealTimers();
});
const target = { name: 'SUMIT over HTTP', create: () => new InMemoryPaymentsStorage() };
subscriptions(target, { describe, it }, world);

it('catches an adapter that drops the listed order ids', async () => {
  let run!: () => Promise<void>;
  subscriptions(
    target,
    {
      describe: (_, fn) => fn(),
      it: (name, fn) => {
        if (name === 'overlapping scans') run = fn;
      },
    },
    (storage) => {
      const w = world(storage);
      const list = w.provider.listPayments;
      w.provider.listPayments = async (...args) => {
        const result = await list(...args);
        if (result.ok) for (const row of result.value.items) row.recurringItemIds = [];
        return result;
      };
      return w;
    }
  );
  await expect(run()).rejects.toThrow('1 !== 2');
});

it('finds an unexpected charge in the create answer without sending another create', async () => {
  const w = new SubscriptionWorld(target.create());
  const send = transport(w);
  const billing = new SumitBilling({
    companyId: 7,
    apiKey: 'test',
    fetch: async (url, init) => {
      const response = await send(url, init);
      if (new URL(String(url)).pathname !== paths.RECURRING_CHARGE) return response;
      const { Data } = (await response.json()) as { Data: Record<string, unknown> };
      w.charge(w.items[0]);
      return answer({ ...Data, Payment: payment(w.row('2'), true) });
    },
  });
  w.provider = createSumitSubscriptionProvider(billing);
  vi.setSystemTime(w.nowMs);
  await w.start();
  w.advance(w.nowMs + 86400000);
  await w.drain();
  expect(w.creates).toHaveLength(1);
  const order = (await w.first()).order!;
  expect(order.recurringItemId).toBe('1');
  expect((await w.storage.get('attempt', order.attemptKeys[0]))?.providerIds).toMatchObject({
    'Data.Payment.ID': '2',
    'Data.RecurringCustomerItemIDs': '1',
  });
  await w.held(2, 'duplicate');
  expect(w.grants).toHaveLength(1);
});
