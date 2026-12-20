import { providerError, providerOk } from '../types/provider-result.js';
import { alertEffect } from './effects.js';
import { recordAnswer } from './checkout.js';
import type { CheckoutObservation } from './decide.js';
import type { CheckoutProvider } from './provider.js';
import type { Checkout, ProviderAttempt } from './records.js';
import type { PaymentsStorage } from './storage.js';

function captureAnswer(attempt: ProviderAttempt, answer: Parameters<typeof recordAnswer>[1], at: number): ProviderAttempt {
  const result = recordAnswer(attempt, answer, at);
  return result.state === 'failed' ? { ...result, cause: 'provider' } : result;
}

const key = (checkout: Checkout) => 'capture:' + checkout.id;
const live = (checkout: Checkout, at: number) =>
  checkout.state === 'open' && checkout.payments.length === 0 && at < checkout.page.expiresAtMs;

export async function captureApproved<Page>(
  storage: PaymentsStorage,
  provider: CheckoutProvider<Page>,
  checkout: Checkout,
  now: () => number,
  marked: ReturnType<typeof import('./evidence.js').evidenceDesk>['marked']
) {
  if (!checkout.page.providerOrderId || !provider.prepareCapture || !live(checkout, now())) return;
  const id = key(checkout);
  if (await storage.get('attempt', id)) return;
  const { capture, evidence } = await marked(checkout, () => provider.prepareCapture!(checkout));
  if (!capture || evidence) return;

  // Compete with cancellation and recheck the lifetime after the approval read.
  for (let i = 0; i < 5; i++) {
    const current = await storage.get('checkout', checkout.id);
    if (!current || (await storage.get('attempt', id))) return;
    const sentAtMs = now();
    if (!live(current, sentAtMs)) return;
    const { amountMinor, currency } = current.order;
    const attempt: ProviderAttempt = {
      type: 'attempt',
      id,
      operation: 'capture',
      account: current.account,
      version: 1,
      terms: { reference: current.reference, providerOrderId: current.page.providerOrderId!, amountMinor, currency },
      state: 'sent',
      sentAtMs,
      answeredAtMs: null,
      providerIds: {},
      error: null,
    };
    const alarm = alertEffect(
      id,
      { account: current.account, checkoutId: checkout.id, reason: 'capture_pending', paymentId: null, detail: id },
      sentAtMs
    );
    alarm.dueAtMs = sentAtMs + 900000;
    if (!(await storage.commit([{ ...current, version: current.version + 1 }, attempt, alarm]))) continue;
    const latest = await storage.get('checkout', checkout.id);
    const fresh = await storage.get('attempt', id);
    const at = now();
    if (!latest || !live(latest, at) || fresh?.state !== 'sent' || at - fresh.sentAtMs >= 60000) return;
    let answer;
    try {
      answer = await capture();
    } catch {
      answer = providerError('unknown_outcome', 'Capture response lost');
    }
    // A concurrent read can already have proved the capture.
    // Even if saving the answer fails, the durable sent attempt protects the follow-up read.
    await storage.commit([captureAnswer(attempt, answer, now())]).catch(() => false);
    return;
  }
  throw Error('Could not claim capture ' + id);
}

export async function capturePending(storage: PaymentsStorage, checkout: Checkout) {
  if (!checkout.page.providerOrderId || checkout.state !== 'open') return false;
  const attempt = await storage.get('attempt', key(checkout));
  return !!attempt && attempt.state !== 'failed';
}

export async function recoverCapture(
  storage: PaymentsStorage,
  checkout: Checkout,
  observation: CheckoutObservation,
  now: () => number
) {
  if (observation.status !== 'read' || !observation.complete || observation.payments.length !== 1) return;
  const [{ payment, shown }] = observation.payments;
  if (shown === 'unsure' || payment.amountMinor !== checkout.order.amountMinor || payment.currency !== checkout.order.currency)
    return;
  const attempt = await storage.get('attempt', key(checkout));
  if (!attempt || attempt.state === 'failed' || attempt.confirmedAtMs != null) return;
  if (attempt.providerIds.paymentId && attempt.providerIds.paymentId !== payment.paymentId) return;
  const ids = { paymentId: payment.paymentId };
  const answer = shown === 'succeeded' ? providerOk(ids) : providerError('rejected', 'Capture declined', { evidence: ids });
  return { ...captureAnswer(attempt, answer, now()), confirmedAtMs: now() };
}
