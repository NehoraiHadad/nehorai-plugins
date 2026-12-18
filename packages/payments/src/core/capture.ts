import { providerError, providerOk } from '../types/provider-result.js';
import { recordAnswer } from './checkout.js';
import type { CheckoutObservation } from './decide.js';
import type { CheckoutProvider } from './provider.js';
import type { Checkout, ProviderAttempt } from './records.js';
import type { PaymentsStorage } from './storage.js';

const key = (checkout: Checkout) => 'capture:' + checkout.id;
const live = (checkout: Checkout, at: number) =>
  checkout.state === 'open' && checkout.payments.length === 0 && at < checkout.page.expiresAtMs;

export async function captureApproved<Page>(
  storage: PaymentsStorage, provider: CheckoutProvider<Page>, checkout: Checkout, now: () => number
) {
  if (!provider.prepareCapture || !live(checkout, now())) return;
  const id = key(checkout);
  if (await storage.get('attempt', id)) return;
  const capture = await provider.prepareCapture(checkout);
  if (!capture) return;

  // Compete with cancellation and recheck the lifetime after the approval read.
  for (let i = 0; i < 5; i++) {
    const current = await storage.get('checkout', checkout.id);
    if (!current || await storage.get('attempt', id)) return;
    const sentAtMs = now();
    if (!live(current, sentAtMs)) return;
    const { amountMinor, currency } = current.order;
    const attempt: ProviderAttempt = {
      type: 'attempt', id, operation: 'capture', account: current.account, version: 1,
      terms: { reference: current.reference, providerOrderId: current.page.providerOrderId!, amountMinor, currency },
      state: 'sent', sentAtMs, answeredAtMs: null, providerIds: {}, error: null,
    };
    if (!await storage.commit([{ ...current, version: current.version + 1 }, attempt])) continue;
    const answer = now() >= current.page.expiresAtMs
      ? providerError('not_sent', 'Checkout expired')
      : await capture().catch(() => providerError('unknown_outcome', 'Capture response lost'));
    // A concurrent read can already have proved the capture.
    await storage.commit([recordAnswer(attempt, answer, now())]);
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
  storage: PaymentsStorage, checkout: Checkout, observation: CheckoutObservation, now: () => number
) {
  if (observation.status !== 'read' || !observation.complete || observation.payments.length !== 1) return;
  const [{ payment, shown }] = observation.payments;
  if (shown === 'unsure' || payment.amountMinor !== checkout.order.amountMinor || payment.currency !== checkout.order.currency) return;
  const attempt = await storage.get('attempt', key(checkout));
  if (!attempt || (attempt.state !== 'sent' && attempt.state !== 'unknown')) return;
  const ids = { paymentId: payment.paymentId };
  const answer = shown === 'succeeded' ? providerOk(ids) : providerError('rejected', 'Capture declined', { evidence: ids });
  return recordAnswer(attempt, answer, now());
}
