/** Reads agreements and sends their cancellations. Every decision is made in agreements.ts. */
import { applyAgreementRead, agreementUnreadable, beginAgreementCancel, closeUnopened } from './agreements.js';
import { providerError } from '../types/provider-result.js';
import { recordAnswer } from './checkout.js';
import { SEND_WITHIN_MS } from './order-review.js';
import { accountId } from './provider.js';
import { paymentKey, type Checkout, type PaymentFact, type ProviderAccount, type ProviderEvent } from './records.js';
import { accountOf } from './storage.js';
import type { AgreementProvider, AgreementRead, Subscriber, SubscriptionPolicy, SubscriptionStorage } from './subscriptions.js';

const MAX_ATTEMPTS = 5;

export interface AgreementSource {
  kind: 'agreement';
  account: ProviderAccount;
  provider: AgreementProvider;
  /** Gates new sales only. Existing agreements are followed whatever it says. */
  salesEnabled: boolean;
}

export function agreementRunner(
  storage: SubscriptionStorage,
  sources: readonly AgreementSource[],
  policy: SubscriptionPolicy,
  now: () => number,
  onRead?: (account: ProviderAccount) => void
) {
  const providerOf = (account: ProviderAccount) => {
    const source = sources.find((s) => accountId(s.account) === accountId(account));
    if (!source) throw new TypeError(`No agreement provider for ${accountId(account)}`);
    return source.provider;
  };

  async function update(subjectId: string, sequence: number, decide: (s: Subscriber, page: Checkout) => Promise<{ writes: Parameters<SubscriptionStorage['commit']>[0] } | null>) {
    for (let i = 0; i < MAX_ATTEMPTS; i++) {
      const s = (await storage.get('subscriber', subjectId))!;
      const page = (await storage.get('checkout', s.subscriptions[sequence - 1].firstCheckoutId))!;
      const change = await decide(s, page);
      if (!change) return false;
      if (await storage.commit(change.writes)) return true;
    }
    throw new Error(`Could not update the agreement of ${subjectId}.${sequence}`);
  }

  async function known(account: ProviderAccount, s: Subscriber, sequence: number, read: AgreementRead) {
    const events = new Map<string, ProviderEvent[]>();
    const facts = new Map<string, PaymentFact>();
    const { sales } = s.subscriptions[sequence - 1].agreement!;
    for (const { id, status } of read.sales) {
      const sale = sales.find((seen) => seen.id === id);
      // Only a sale that is still to be decided, or that changed, needs its evidence.
      if (sale?.decision && sale.status === status) continue;
      events.set(id, await storage.eventsForOrder(account, read.id, id));
      const fact = await storage.get('payment', paymentKey(account, id));
      if (fact) facts.set(fact.id, fact);
    }
    return { events, facts };
  }

  /** Look now and decide. False when the provider did not answer: nothing was concluded. */
  async function refresh(subjectId: string, sequence: number): Promise<boolean> {
    const s = (await storage.get('subscriber', subjectId))!;
    const sub = s.subscriptions[sequence - 1];
    const id = sub.agreement!.id;
    if (id === null) return false;
    const account = accountOf(s, sub);
    const readAtMs = now();
    const result = await providerOf(account).readAgreement(id);
    if (!result.ok) {
      await update(subjectId, sequence, async (latest) => agreementUnreadable(latest, sequence, result.error.message, now()));
      return false;
    }
    onRead?.(account);
    const read = result.value;
    let concluded = true;
    await update(subjectId, sequence, async (latest, checkout) => {
      const { status } = latest.subscriptions[sequence - 1].agreement!;
      // An agreement that was approved does not vanish. Another account's credentials look exactly like this.
      concluded = read.status !== 'missing' || status === 'approval_pending' || status === 'missing';
      if (!concluded) return agreementUnreadable(latest, sequence, `Agreement ${id} is not known to the provider`, now());
      return applyAgreementRead(latest, { sequence, checkout, read, readAtMs, now: now(), policy, ...(await known(account, latest, sequence, read)) });
    });
    return concluded;
  }

  async function cancel(subjectId: string, sequence: number) {
    let begun: ReturnType<typeof beginAgreementCancel> = null;
    const committed = await update(subjectId, sequence, async (s) => {
      begun = beginAgreementCancel(s, sequence, now());
      return begun && begun.change;
    });
    if (!committed || !begun) return;
    const { attempt } = begun as NonNullable<ReturnType<typeof beginAgreementCancel>>;
    const answer = now() < attempt.sentAtMs + SEND_WITHIN_MS
      ? await providerOf(attempt.account).cancelAgreement(String(attempt.terms.agreementId), String(attempt.terms.reason))
      : providerError('not_sent', 'Too late to send');
    await storage.commit([recordAnswer(attempt, answer, now())]);
    await refresh(subjectId, sequence);
  }

  /** Everything due for this subscriber's agreements. A cancellation is sent only after a look. */
  async function runDue(s: Subscriber) {
    for (const { sequence, agreement } of s.subscriptions) {
      if (!agreement) continue;
      const at = now();
      const cancelDue = agreement.cancelAtMs !== null && agreement.cancelAtMs <= at;
      const readDue = agreement.nextReadAtMs !== null && agreement.nextReadAtMs <= at;
      if (!cancelDue && !readDue) continue;
      if (agreement.id === null) {
        if (at >= agreement.deadlineMs) await update(s.id, sequence, async (latest, page) =>
          latest.subscriptions[sequence - 1].agreement!.id === null ? closeUnopened(latest, sequence, page, at, policy) : null);
        continue;
      }
      await refresh(s.id, sequence);
      await cancel(s.id, sequence);
    }
  }

  return { refresh, runDue };
}
