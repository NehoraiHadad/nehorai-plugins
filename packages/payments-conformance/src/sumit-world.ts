import { providerError, providerOk } from '@nehorai/payments';
import {
  israelTime,
  type OrderTerms,
  type RecurringItem,
  type SubscriptionProvider,
  type SubscriptionStorage,
  type ReversalStorage,
  type RenewalRow,
} from '@nehorai/payments/core';
import { World, HOUR } from './storage-world.js';

interface Item extends RecurringItem {
  ours: boolean;
  terms: OrderTerms;
  next: number;
  retry: number | null;
}

export const january = Date.parse('2026-01-15T08:00Z');
export const february = Date.parse('2026-02-15T08:00Z');
export const march = Date.parse('2026-03-15T08:00Z');

export class Sumit extends World {
  override nowMs = january;
  declare readonly storage: SubscriptionStorage & ReversalStorage;
  readonly items: Item[] = [];
  sentAt: number[] = [];
  readonly creates: OrderTerms[] = [];
  readonly cancels: string[] = [];
  readonly delayed: OrderTerms[] = [];
  readonly orderIds = new Map<string, string>();
  readonly windows: number[][] = [];
  createAnswer: 'ok' | 'lost' | 'late' | 'not_sent' = 'ok';
  loseCancel = false;
  decline = false;
  retryAfter = 24 * HOUR;
  otherCard = false;
  incomplete = false;
  visibleAfter = 0;
  hideIdUntil = 0;
  unsureUntil = 0;
  itemFields: Partial<RecurringItem> = {};

  constructor(storage: SubscriptionStorage & ReversalStorage) {
    super(storage);
  }

  pay(over: Parameters<World['makePayment']>[2] = {}, page = 'first.1') {
    this.makePayment(String(this.made.length + 1), page, { date: new Date(this.nowMs).toISOString(), customerId: '11', paymentMethodId: '22', ...over });
  }

  apply(terms: OrderTerms, ours = true): Item {
    const item: Item = {
      ours,
      terms,
      id: String(this.items.length + 1),
      description: terms.reference,
      status: 'active',
      providerStatus: 0,
      amountMinor: terms.amountMinor,
      currency: terms.currency,
      quantity: terms.quantity,
      dateStart: new Date(israelTime(terms.dateStart)).toISOString(),
      next: israelTime(terms.dateStart, 420),
      retry: null,
      ...this.itemFields,
    };
    this.items.push(item);
    return item;
  }

  charge(item: Item, at = this.nowMs) {
    const id = String(this.made.length + 1);
    this.makePayment(id, [], {
      date: new Date(at).toISOString(),
      paymentMethodId: this.otherCard ? '33' : item.terms.paymentMethodId,
      customerId: item.terms.customerId,
      amountMinor: item.amountMinor!,
      currency: item.currency ?? item.terms.currency,
      succeeded: !this.decline,
      visibleAfterMs: at - this.nowMs + this.visibleAfter,
    });
    this.orderIds.set(id, item.id);
    if (this.decline) item.retry = at + this.retryAfter;
    else item.retry = null;
  }

  advance(to: number) {
    for (const item of this.items) {
      if (item.status !== 'active') continue;
      while ((item.retry ?? item.next) <= to) {
        const at = item.retry ?? item.next;
        // No new instalment while the previous one is being retried.
        while (item.next <= at) {
          const date = new Date(item.next);
          date.setUTCMonth(date.getUTCMonth() + 1);
          item.next = israelTime(date.toISOString().slice(0, 10), 420);
        }
        this.charge(item, Math.max(at, this.nowMs));
      }
    }
    this.nowMs = to;
  }

  row(id: string): RenewalRow {
    const { payment, succeeded, references } = this.made.find((m) => m.payment.paymentId === id)!;
    const order = this.orderIds.get(id);
    return {
      payment: { ...payment },
      shown: this.nowMs < this.unsureUntil ? 'unsure' : succeeded ? 'succeeded' : 'declined',
      recurringItemIds: order && this.nowMs >= this.hideIdUntil ? [order] : [],
      reference: references[0] ?? null,
    };
  }

  readonly sumit: SubscriptionProvider = {
    createOrder: async (terms) => {
      this.sentAt.push(this.nowMs);
      this.creates.push({ ...terms });
      if (this.createAnswer === 'not_sent') {
        this.createAnswer = 'ok';
        return providerError('not_sent', 'offline');
      }
      if (this.createAnswer === 'late') this.delayed.push({ ...terms });
      else {
        const item = this.apply({ ...terms });
        if (this.createAnswer === 'ok') return providerOk({ recurringItemId: item.id });
      }
      return providerError('unknown_outcome', 'timeout');
    },
    cancelOrder: async (id, customerId) => {
      this.cancels.push(id);
      const item = this.items.find((i) => i.id === id)!;
      if (item.terms.customerId !== customerId) return providerError('invalid_request', 'Wrong customer');
      item.status = 'canceled';
      item.providerStatus = 9;
      return this.loseCancel ? providerError('unknown_outcome', 'timeout') : providerOk({});
    },
    listOrders: async (customer) => providerOk(this.items.filter((i) => i.terms.customerId === customer).map((i) => ({ ...i }))),
    listPayments: async (from, through) => {
      this.windows.push([from, through]);
      const items = this.made
        .filter((m) => {
          const at = Date.parse(m.payment.date!);
          return m.visibleAtMs <= this.nowMs && from <= at && at <= through;
        })
        .map((m) => this.row(m.payment.paymentId));
      return providerOk({ items, complete: !this.incomplete });
    },
    getPayment: async (p) => providerOk(this.row(p.seen.payment.paymentId)),
  };
}
