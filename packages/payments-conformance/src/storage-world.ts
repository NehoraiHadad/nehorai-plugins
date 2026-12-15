/**
 * A pretend app and a pretend provider around one PaymentsStorage, and the parties that act on
 * them at the same time: a lookup (return page or webhook), a sweep, a cancel, a purchase, an
 * effect worker.
 *
 * Each party is a generator that stops wherever another one could get in between: after reading
 * the provider, after reading the storage, after a commit. `everyInterleaving` runs them in those orders.
 */
import {
  cancelCheckout,
  checkoutReference,
  claimCheckout,
  claimEffect,
  completeEffect,
  decideCheckout,
  openCheckout,
  paymentsRecordedElsewhere,
  recordPage,
  type Alert,
  type CheckoutObservation,
  type Effect,
  type Order,
  type PaymentsStorage,
  type ProviderPayment,
} from '@nehorai/payments/core';
import { providerError, providerOk } from '@nehorai/payments';

export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;
const START = 1_800_000_000_000;
const FOREVER = START + 1000 * DAY;
const LEASE = 2 * MINUTE;
export const ACCOUNT = { provider: 'sim', merchantAccount: 'test' };

/** What a party does between two points where another one may run. */
export type Party = AsyncGenerator<void, void, void>;

/** How the provider answers: everything, only names without judging them, or not at all. */
export type Listing = 'complete' | 'partial' | 'unreadable';

interface MadePayment {
  payment: ProviderPayment;
  references: string[];
  succeeded: boolean;
  visibleAtMs: number;
}

export class World {
  nowMs = START;
  readonly made: MadePayment[] = [];
  /** Links buyers were given, by checkout id. */
  readonly links = new Map<string, { orderId: string; expiresAtMs: number }>();
  /** The app's own database: what its handlers did, by effect key. */
  readonly fulfilled = new Map<string, { orderId: string; paymentId: string }>();
  readonly orders = new Map<string, 'waiting' | 'closed' | 'fulfilled'>();
  readonly alerts = new Map<string, Alert>();
  private readonly broken: string[] = [];

  constructor(readonly storage: PaymentsStorage) {}

  order(id: string, over: Partial<Order> = {}): Order {
    return { id, kind: 'pack', subjectId: 'user', amountMinor: 4900, currency: 'ILS', latePayment: 'grant', details: { credits: 100 }, ...over };
  }

  // ------------------------------------------------------------------ the provider

  /** A payment made on a checkout's page. `visibleAfterMs`: how long listings do not show it yet. */
  makePayment(
    paymentId: string,
    checkoutIds: string | string[],
    over: Partial<ProviderPayment> & { succeeded?: boolean; visibleAfterMs?: number } = {}
  ): void {
    const { succeeded = true, visibleAfterMs = 0, ...facts } = over;
    const payment = { paymentId, amountMinor: 4900, currency: 'ILS', date: null, customerId: 'c1', paymentMethodId: null, documentId: null, ...facts };
    const references = [checkoutIds].flat().map((id) => checkoutReference('app', id));
    this.made.push({ payment, references, succeeded, visibleAtMs: this.nowMs + visibleAfterMs });
  }

  protected list(checkoutId: string, listing: Listing): CheckoutObservation {
    const readAtMs = ++this.nowMs;
    if (listing === 'unreadable') return { status: 'unreadable', readAtMs };
    const reference = checkoutReference('app', checkoutId);
    const payments = this.made
      .filter((m) => m.references.includes(reference) && m.visibleAtMs <= readAtMs)
      .map(({ payment, succeeded }) => ({ payment, shown: listing === 'partial' ? ('unsure' as const) : succeeded ? ('succeeded' as const) : ('declined' as const) }));
    return { status: 'read', readAtMs, complete: listing === 'complete', payments };
  }

  // ------------------------------------------------------------------ the parties

  /** A return page or a webhook: list the payments, decide, commit; on a conflict decide again. */
  async *lookup(checkoutId: string, listing: Listing = 'complete'): Party {
    const observation = this.list(checkoutId, listing);
    yield;
    const recordedElsewhere: string[] = [];
    for (const attempt of tries()) {
      void attempt;
      const checkout = await this.storage.get('checkout', checkoutId);
      if (checkout === null) return;
      yield;
      const decision = decideCheckout(checkout, observation, this.nowMs, { recordedElsewhere });
      if (await this.storage.commit(decision.writes)) return;
      recordedElsewhere.push(...(await paymentsRecordedElsewhere(this.storage, decision)));
    }
  }

  /** A sweep run: lease what is due, then look it up. */
  async *sweep(listing: Listing = 'complete'): Party {
    for (const due of await this.storage.dueCheckouts(this.nowMs, 10)) {
      yield;
      const claimed = claimCheckout(due, this.nowMs, LEASE);
      if (claimed === null || !(await this.storage.commit([claimed]))) continue;
      yield;
      yield* this.lookup(due.id, listing);
    }
  }

  async *cancel(orderId: string): Party {
    for (const attempt of tries()) {
      void attempt;
      const checkout = await this.storage.latestCheckout(orderId);
      if (checkout === null) return;
      yield;
      const decision = cancelCheckout(checkout, this.nowMs);
      if (decision.status !== 'canceled' || (await this.storage.commit(decision.writes))) return;
    }
  }

  /** A buyer pressing "pay". `answer`: what the provider says to opening the page. */
  async *buy(order: Order, answer: 'page' | 'lost' | 'refused' = 'page'): Party {
    if (!this.orders.has(order.id)) this.orders.set(order.id, 'waiting');
    for (const attempt of tries()) {
      void attempt;
      const latest = await this.storage.latestCheckout(order.id);
      yield;
      const opening = openCheckout({ app: 'app', account: ACCOUNT, order, validForMs: HOUR, latest, nowMs: this.nowMs });
      if (opening.status === 'refused') return;
      if (opening.status === 'reuse') return this.giveLink(opening.checkout.id, order.id, opening.checkout.page.expiresAtMs);
      if (!(await this.storage.commit(opening.writes))) continue;
      yield;
      yield* this.receivePage(opening.checkout.id, order, answer);
      return;
    }
  }

  private async *receivePage(checkoutId: string, order: Order, answer: 'page' | 'lost' | 'refused'): Party {
    const expiresAtMs = this.nowMs + HOUR;
    const result =
      answer === 'lost'
        ? providerError('unknown_outcome', 'timeout')
        : answer === 'refused'
          ? providerError('rejected', 'no')
          : providerOk({ url: `https://pay.example/${checkoutId}`, amountMinor: order.amountMinor, currency: order.currency, expiresAtMs });
    for (const attempt of tries()) {
      void attempt;
      const checkout = await this.storage.get('checkout', checkoutId);
      const asked = await this.storage.get('attempt', `open_page:${checkoutId}`);
      if (checkout === null || asked === null) return void this.broken.push(`${checkoutId} or its attempt was not stored`);
      yield;
      const { url, writes } = recordPage(checkout, asked, result, this.nowMs);
      if (!(await this.storage.commit(writes))) continue;
      if (url !== null) this.giveLink(checkoutId, order.id, expiresAtMs);
      return;
    }
  }

  private giveLink(checkoutId: string, orderId: string, expiresAtMs: number): void {
    for (const [id, link] of this.links) {
      if (id !== checkoutId && link.orderId === orderId) this.broken.push(`the buyer of ${orderId} got two links: ${id} and ${checkoutId}`);
    }
    this.links.set(checkoutId, { orderId, expiresAtMs });
  }

  /** An effect worker. `dies`: the process ends after the handler ran, before that is recorded. */
  async *worker(dies = false): Party {
    for (const due of await this.storage.dueEffects(this.nowMs, 50)) {
      yield;
      const claim = claimEffect(due, this.nowMs, LEASE);
      if (claim === null || !(await this.storage.commit(claim.writes))) continue;
      yield;
      this.handle(claim.effect);
      if (dies) return;
      yield;
      await this.storage.commit([completeEffect(claim.effect, this.nowMs)]);
    }
  }

  /** The app's handlers, as EffectHandlers asks: idempotent on the key, and `close` never undoes `fulfil`. */
  private handle({ id, task }: Effect): void {
    if (task.kind === 'alert') this.alerts.set(id, task.alert);
    else if (task.kind === 'fulfil') {
      this.fulfilled.set(id, { orderId: task.order.id, paymentId: task.payment.paymentId });
      this.orders.set(task.order.id, 'fulfilled');
    } else if (task.kind === 'close' && this.orders.get(task.order.id) === 'waiting') this.orders.set(task.order.id, 'closed');
  }

  // ------------------------------------------------------------------ the end of the story

  /** Let time pass with a healthy provider until nothing is due any more. */
  async finish(): Promise<void> {
    for (let round = 0; round < 100; round++) {
      await toEnd(this.worker());
      await toEnd(this.sweep());
      const [checkout] = await this.storage.dueCheckouts(FOREVER, 1);
      const [effect] = await this.storage.dueEffects(FOREVER, 1);
      const times = [checkout?.nextCheckAtMs, effect?.dueAtMs].filter((t): t is number => typeof t === 'number');
      if (times.length === 0) return this.checkNothingIsLeft();
      this.nowMs = Math.max(this.nowMs, Math.min(...times));
    }
    this.broken.push('the work never ends');
  }

  /** The queries said that nothing is due: the records themselves must agree. */
  private async checkNothingIsLeft(): Promise<void> {
    for (const orderId of this.orders.keys()) {
      const latest = await this.storage.latestCheckout(orderId);
      for (let sequence = latest?.sequence ?? 0; sequence > 0; sequence--) {
        const checkout = await this.storage.get('checkout', `${orderId}.${sequence}`);
        if (checkout?.nextCheckAtMs !== null) this.broken.push(`checkout ${orderId}.${sequence} is due and no query lists it`);
      }
    }
  }

  /** What must hold at the end, whatever happened in whatever order. */
  async problems(): Promise<string[]> {
    const problems = [...this.broken];
    const holds = new Set((await this.storage.openHolds(1000)).map((fact) => fact.id));
    const fulfilledOrders = new Map<string, string>();
    for (const { payment, succeeded, references } of this.made) {
      const { paymentId } = payment;
      const fact = await this.storage.get('payment', `sim:test:${paymentId}`);
      if (!succeeded) {
        if (fact !== null) problems.push(`declined payment ${paymentId} was recorded as money`);
        continue;
      }
      if (fact === null || fact.checkoutId === null) {
        problems.push(`payment ${paymentId} was lost`);
        continue;
      }
      if (!references.includes(checkoutReference('app', fact.checkoutId))) problems.push(`payment ${paymentId} was recorded on ${fact.checkoutId}`);
      const given = this.fulfilled.get(`fulfil:${fact.id}`);
      if (fact.disposition.status === 'held') {
        if (given !== undefined) problems.push(`held payment ${paymentId} fulfilled an order`);
        if (!holds.has(fact.id)) problems.push(`held payment ${paymentId} is not listed for a person`);
        if (!this.alerts.has(`alert:hold:${fact.id}`)) problems.push(`nobody was told of held payment ${paymentId}`);
        continue;
      }
      const checkout = await this.storage.get('checkout', fact.checkoutId);
      if (checkout === null || checkout.state !== 'paid' || checkout.winningPaymentId !== paymentId) {
        problems.push(`payment ${paymentId} fulfilled ${fact.checkoutId}, which does not say so`);
        continue;
      }
      const { order } = checkout;
      if (payment.amountMinor !== order.amountMinor || payment.currency !== order.currency) problems.push(`payment ${paymentId} of another amount fulfilled ${order.id}`);
      if (given?.orderId !== order.id || this.orders.get(order.id) !== 'fulfilled') problems.push(`order ${order.id} was paid and not fulfilled`);
      const other = fulfilledOrders.get(order.id);
      if (other !== undefined) problems.push(`order ${order.id} was fulfilled by ${other} and ${paymentId}`);
      fulfilledOrders.set(order.id, paymentId);
    }
    if (this.fulfilled.size !== fulfilledOrders.size) problems.push(`${this.fulfilled.size} fulfilments for ${fulfilledOrders.size} paid orders`);
    for (const [orderId, state] of this.orders) {
      const checkout = await this.storage.latestCheckout(orderId);
      const released = checkout?.state === 'closed' && checkout.closedReason !== 'held';
      if (released && state !== 'closed') problems.push(`order ${orderId} ended ${checkout.closedReason} and the app was not told`);
      if (!released && state === 'closed') problems.push(`order ${orderId} was released while its checkout is ${checkout?.state}`);
    }
    return problems;
  }
}

/** A conflict is retried, but a storage that always reports one must fail the test and not hang it. */
function* tries(): Generator<number> {
  for (let i = 0; i < 50; i++) yield i;
  throw new Error('50 conflicts in a row');
}

export async function toEnd(party: Party): Promise<void> {
  while (!(await party.next()).done);
}

/** One telling of a story: who acts, and what must hold once they all have. */
export interface Story {
  parties: Party[];
  check: () => Promise<void>;
  /** Dropping a paused worker leaves only its durable writes and external calls. */
  killable?: Party[];
}

/** How often a party may be interrupted in one telling. Two suffice for a lost update; three leaves room. */
const INTERRUPTIONS = 3;

/**
 * Tells one story, asking `pick` who goes on whenever more than one party may: the one that was
 * running (always option 0 while it is not done) or, while interruptions are left, another.
 */
async function tell(story: () => Promise<Story>, pick: (step: number, options: number) => number, interruptions: number): Promise<{ picks: number[]; options: number[] }> {
  // Let the test runner breathe: an in-memory storage never leaves the microtask queue.
  await new Promise((resolve) => setImmediate(resolve));
  const { parties, check, killable } = await story();
  if (killable) interruptions = Math.min(interruptions, INTERRUPTIONS);
  const names = new Map(parties.map((party, i) => [party, i]));
  const picks: number[] = [];
  const options: number[] = [];
  const order: number[] = [];
  let running: Party | undefined;
  try {
    while (parties.length > 0) {
      const others = parties.filter((party) => party !== running);
      const able = running === undefined ? others : interruptions > 0 ? [running, ...others] : [running];
      const canKill = running && interruptions > 0 && killable?.includes(running);
      const count = able.length + (canKill ? 1 : 0);
      const choice = pick(picks.length, count);
      picks.push(choice);
      options.push(count);
      if (running && canKill && choice === able.length) {
        interruptions--;
        order.push(-1);
        parties.splice(parties.indexOf(running), 1);
        running = undefined;
        continue;
      }
      if (running !== undefined && choice > 0) interruptions--;
      running = able[choice]!;
      order.push(names.get(running)!);
      if ((await running.next()).done) {
        parties.splice(parties.indexOf(running), 1);
        running = undefined;
      }
    }
    await check();
  } catch (error) {
    throw new Error(`with the parties acting in the order ${order.join('')}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
  return { picks, options };
}

/**
 * Tells a story in every order its parties' steps can run in with up to three interruptions; or,
 * for a storage too slow for that, in `sample` orders, the same ones every time. Only stories without kills sample beyond the bound.
 */
export async function everyInterleaving(story: () => Promise<Story>, sample?: number): Promise<void> {
  if (sample !== undefined) {
    let seed = 1;
    const random = (options: number) => (seed = (seed * 48271) % 2147483647) % options;
    for (let i = 0; i < sample; i++) await tell(story, (_step, options) => random(options), Number.POSITIVE_INFINITY);
    return;
  }
  let fixed: number[] = [];
  for (;;) {
    const { picks, options } = await tell(story, (step) => fixed[step] ?? 0, INTERRUPTIONS);
    let last = picks.length - 1;
    while (last >= 0 && picks[last]! + 1 >= options[last]!) last--;
    if (last < 0) return;
    fixed = [...picks.slice(0, last), picks[last]! + 1];
  }
}
