import assert from 'node:assert/strict';
import { key, type SubscriptionWorld } from './subscription-world.js';

export async function checkLedger(w: SubscriptionWorld) {
  const db = w.storage;
  const s = await w.buyer();
  for (const entry of s.owed) {
    const notices = [...w.alerts.values()].filter((a) => a.owedKind === entry.kind && a.paymentKey === entry.paymentKey);
    assert.equal(notices.length, 1, 'each obligation must reach one alert key');
    assert.equal(notices[0].subjectId, s.id);
    assert.equal(notices[0].orderKind, 'subscription_first');
    const fact = await db.get('payment', entry.paymentKey);
    const sub = s.subscriptions[fact!.subscription!.sequence - 1];
    assert.equal(notices[0].orderId, (await db.get('checkout', sub.firstCheckoutId))!.order.id);
  }
  const admissions = new Set<string>();
  assert.equal(w.fulfilled.size, 0, 'ordinary fulfil granted a subscription');
  const scan = await db.get('scan', 'sim:test');
  if (s.subscriptions.length) assert(Number.isFinite(scan?.nextCheckAtMs));
  let open = s.owed.some((o) => !o.resolution) || (s.erasedAtMs !== null && !w.quiet.size);
  for (const sub of s.subscriptions) {
    const c = await db.get('checkout', sub.firstCheckoutId);
    assert(c);
    if (c.state === 'opening' || c.state === 'open') assert.notEqual(c.nextCheckAtMs, null);
    const order = sub.order;
    if (sub.status !== 'ended' || (order && ['wanted', 'creating', 'unresolved', 'exists'].includes(order.state))) open = true;
    if (order?.state === 'unresolved' || order?.state === 'exists') assert.notEqual(order.nextReadAtMs, null, 'missing order watch');
    for (const id of order?.attemptKeys ?? []) {
      const attempt = await db.get('attempt', id);
      assert(attempt);
      if (attempt.state === 'sent' || attempt.state === 'unknown') open = true;
    }
    for (const [period, p] of sub.periods.entries()) {
      assert.equal(p.index, period, 'period paid twice or out of order');
      assert(!admissions.has(p.paymentKey), 'charge admitted twice');
      admissions.add(p.paymentKey);
      const made = w.made.find((m) => key(m.payment.paymentId) === p.paymentKey);
      assert(made?.succeeded);
      assert.equal(made.payment.amountMinor, sub.plan.amountMinor);
      assert.equal(made.payment.currency, sub.plan.currency);
      if (period === 0) assert(made.references.includes(c.reference));
      else {
        const itemId = w.orderIds.get(made.payment.paymentId);
        assert(itemId && (order?.recurringItemId === itemId || sub.pastOrders?.some(o => o.recurringItemId === itemId)));
        const at = Date.parse(made.payment.date!);
        if (sub.stop) assert(at < sub.stop.atMs);
        // All stories start on January 15. Scheduled charges and retries are in the morning.
        const d = new Date(at);
        assert.equal(d.getUTCMonth() + (d.getUTCDate() < 15 ? -1 : 0), period);
      }
      const fact = await db.get('payment', p.paymentKey);
      assert.deepEqual(fact?.subscription, { subjectId: s.id, sequence: sub.sequence, period });
      assert.equal(fact?.disposition.status, 'fulfilled');
      const delivery = await db.get('effect', 'period_paid:' + p.paymentKey);
      assert(delivery?.doneAtMs != null);
      assert.equal(delivery.result, w.results.get(delivery.id));
      if (delivery.result === 'granted')
        assert(w.grants.some((g) => g.paymentKey === p.paymentKey && g.sequence === sub.sequence && g.period === period));
      else assert(s.owed.some((o) => o.paymentKey === p.paymentKey && o.kind === (delivery.result === 'blocked' ? 'refund' : 'superseded')));
    }
  }
  for (const { payment, succeeded } of w.made) {
    const id = key(payment.paymentId);
    const fact = await db.get('payment', id);
    const pending = await db.get('pending', id);
    if (pending && (!fact || !['succeeded', 'declined'].includes(fact.evidence?.lookup.shown ?? '')))
      assert.notEqual(pending.nextCheckAtMs, null, 'abandoned payment');
    if (fact?.disposition.status === 'fulfilled' && fact.subscription?.period !== 0) assert(admissions.has(id));
    if (!succeeded) {
      assert(!fact || fact.disposition.status === 'declined');
      continue;
    }
    if (fact?.disposition.status === 'held') {
      if (fact.checkoutId && !fact.disposition.hold.resolution) open = true;
      if (!fact.checkoutId && fact.disposition.hold.reason === 'late' && !fact.disposition.hold.resolution)
        assert(s.owed.some((o) => o.paymentKey === id && o.kind === 'refund' && !o.resolution));
      assert(!admissions.has(id));
      continue;
    }
    if (admissions.has(id) || s.owed.some((o) => o.paymentKey === id && o.kind === 'refund')) continue;
    assert(
      pending?.nextCheckAtMs != null &&
        pending.unattributedAlerted &&
        w.alertsFor('renewal_unattributed').some((a) => a.paymentId === payment.paymentId),
      'lost ' + id
    );
  }
  if (open) assert.notEqual(s.nextCheckAtMs, null, 'open subscriber is not scheduled');
  for (const [i, g] of w.grants.entries()) {
    assert(!g.erased, 'grant after deletion');
    assert(admissions.has(g.paymentKey));
    const period = s.subscriptions[g.sequence - 1]?.periods[g.period];
    assert.equal(period?.paymentKey, g.paymentKey);
    const prev = w.grants[i - 1];
    assert(!prev || prev.sequence < g.sequence || (prev.sequence === g.sequence && prev.period < g.period), 'grants out of order');
  }
  for (const item of w.items) {
    if (!item.ours) {
      assert(!w.cancels.includes(item.id));
      continue;
    }
    if (item.status !== 'active') continue;
    const sub = s.subscriptions.find((x) => x.order?.terms?.reference === item.terms.reference);
    const o = sub?.order;
    assert(
      o &&
        o.nextReadAtMs !== null &&
        s.nextCheckAtMs !== null &&
        (o.state === 'unresolved' || (o.state === 'exists' && o.recurringItemId === item.id && sub.status === 'live' && !sub.stop && !s.erasedAtMs)),
      'unwatched standing order'
    );
  }
}
