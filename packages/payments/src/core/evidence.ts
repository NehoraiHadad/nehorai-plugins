import { finishBlocked } from './delivery.js';
import { alertEffect, completeEffect } from './effects.js';
import { fullyReversed } from './reversals.js';
import { DAY } from './periods.js';
import { accountId } from './provider.js';
import {
  paymentKey,
  type Checkout,
  type OwnerNote,
  type PaymentsRecord,
  type ProviderAccount,
  type ProviderEvent,
  type ProviderEventInput,
  type ReadMark,
  type ReturnEvidence,
} from './records.js';
import type { PaymentsStorage } from './storage.js';

type Note = Omit<OwnerNote, 'atMs'>;
const valid = (note: Note) => note.by.trim() && note.note.trim();

export function evidenceDesk(db: PaymentsStorage, now: () => number, manual: (account: ProviderAccount) => boolean) {
  // An ambiguous commit is success only if the immutable identity exists.
  async function storeEvent(input: ProviderEventInput, mark?: ReadMark) {
    if (!manual(input.account)) throw Error('Expected manual account');
    const event: ProviderEvent = { ...input, type: 'providerEvent', version: 1, receivedAtMs: now() };
    const { id, account, captureId } = event;
    const writes: PaymentsRecord[] = [
      event,
      alertEffect(
        'event:' + id,
        {
          account,
          reason: 'provider_event',
          checkoutId: mark?.checkoutId ?? null,
          paymentId: captureId ?? null,
          detail: id,
        },
        now()
      ),
    ];
    if (mark) writes.push({ ...mark, version: 2, closedAtMs: now() });
    try {
      if ((await db.get('providerEvent', id)) || (await db.commit(writes))) return true;
    } catch {
      /* read back even after losing the answer */
    }
    return !!(await db.get('providerEvent', id));
  }

  async function marked<T extends { evidence?: ReturnEvidence }>(checkout: Checkout, read: () => Promise<T>): Promise<T> {
    const {
      account,
      page: { providerOrderId: orderId },
    } = checkout;
    if (!manual(account)) return read();
    if (!orderId) throw Error('Missing provider order');
    const prefix = accountId(account) + ':' + orderId + ':';
    const mark: ReadMark = {
      type: 'readMark',
      id: prefix + globalThis.crypto.randomUUID(),
      checkoutId: checkout.id,
      account,
      orderId,
      version: 1,
      openedAtMs: now(),
    };
    if (!(await db.commit([mark]))) throw Error('Could not open read mark');
    let result: T;
    try {
      result = await read();
    } catch (error) {
      // No observation was returned. Only an unpersisted observation needs a durable barrier.
      await closeAfterRead(mark);
      throw error;
    }
    const e = result.evidence;
    if (e) {
      const input: ProviderEventInput = {
        ...e,
        source: 'read',
        kind: 'refund',
        eventType: 'order.money_returned',
        account,
        orderId,
        id: 'read:' + prefix + e.digest,
      };
      // Only the first try couples the close to the evidence. A desk close cannot veto it.
      for (let i = 0; i < 5; i++) {
        if (await storeEvent(input, i === 0 ? mark : undefined).catch(() => false)) break;
        if (i === 4) throw Error('Could not store provider evidence');
      }
    }
    await closeAfterRead(mark, !!e);
    return result;
  }

  async function closeAfterRead(mark: ReadMark, mayAlreadyBeClosed = false) {
    const current = mayAlreadyBeClosed ? await db.get('readMark', mark.id) : mark;
    if (
      current?.closedAtMs == null &&
      !(await db.commit([{ ...mark, version: 2, closedAtMs: now() }])) &&
      (await db.get('readMark', mark.id))?.closedAtMs == null
    )
      throw Error('Could not close read mark');
  }

  async function markHandled(id: string, note: Note, bookingId?: string) {
    const event = await db.get('providerEvent', id);
    if (!event || !valid(note) || !manual(event.account)) return false;
    if (event.handled) return true;
    if (bookingId) {
      const booking = await db.get('reversal', bookingId);
      if (!booking || accountId(booking.account) !== accountId(event.account) || !['proven', 'lost'].includes(booking.state))
        return false;
      const fact = await db.get('payment', booking.paymentKey);
      if (
        !fact ||
        (event.captureId && event.captureId !== fact.payment.paymentId && !event.captureIds?.includes(fact.payment.paymentId))
      )
        return false;
      if (
        event.orderId &&
        (!fact.checkoutId || (await db.get('checkout', fact.checkoutId))?.page.providerOrderId !== event.orderId)
      )
        return false;
    }
    return db.commit([
      { ...event, version: event.version + 1, handled: { ...note, atMs: now(), ...(bookingId && { bookingId }) } },
    ]);
  }

  async function closeReadMark(id: string, note: Note) {
    const mark = await db.get('readMark', id);
    const at = now();
    if (!mark || !valid(note) || mark.closedAtMs != null || at - mark.openedAtMs < 900000 || !manual(mark.account)) return false;
    const c = await db.get('checkout', mark.checkoutId);
    if (!c) return false;
    const writes: PaymentsRecord[] = [
      { ...mark, version: mark.version + 1, closedAtMs: at, owner: { ...note, atMs: at } },
      { ...c, version: c.version + 1, readMarkClosed: true },
    ];
    if (c.winningPaymentId) {
      const key = c.fulfilKey ?? 'fulfil:' + paymentKey(c.account, c.winningPaymentId);
      const effect = await db.get('effect', key);
      if (effect && effect.doneAtMs === null) {
        writes.push(completeEffect(effect, at, 'blocked'));
        // A fully reversed payment was already closed by the booking transaction.
        const fact = await db.get('payment', paymentKey(c.account, c.winningPaymentId));
        if (fact && !fullyReversed(fact)) await finishBlocked(db, effect, 'read_mark_closed', writes, at);
      }
    }
    return db.commit(writes);
  }

  async function checkMarks() {
    for (const m of await db.staleReadMarks(now() - 900000)) {
      await db.commit([
        alertEffect(
          'stuck:' + m.id,
          { account: m.account, reason: 'read_stuck', checkoutId: m.checkoutId, paymentId: null, detail: m.id },
          now()
        ),
      ]);
    }
  }

  async function dailyCheck() {
    await checkMarks();
    for (const e of await db.unhandledEvents()) {
      if (now() - e.receivedAtMs >= 3 * DAY)
        await db.commit([
          alertEffect(
            'overdue:' + Math.floor(now() / DAY) + ':' + e.id,
            { account: e.account, reason: 'event_overdue', checkoutId: null, paymentId: e.captureId ?? null, detail: e.id },
            now()
          ),
        ]);
    }
  }
  async function bookingContext(key: string) {
    const fact = await db.get('payment', key);
    if (!fact || !manual(fact.account)) return null;
    const bookings = (await db.reversalsForPayment(key)).filter((r) => r.state === 'proven' || r.state === 'lost' || r.state === 'open');
    return { fact, factVersion: fact.version, bookings, requiresChoice: fact.disputedMinor > 0 || bookings.length > 0 };
  }
  return {
    marked,
    checkMarks,
    api: {
      ingestProviderEvent: (input: ProviderEventInput) => storeEvent(input),
      markHandled,
      closeReadMark,
      dailyCheck,
      bookingContext,
      listUnhandled: () => db.unhandledEvents(),
    },
  };
}
