import type { ProviderError } from '../types/provider-result.js';
import { alertEffect } from './effects.js';
import { DAY, israelDate } from './periods.js';
import { accountId, type CheckoutProvider } from './provider.js';
import type { ProviderAccount, ProviderActivity } from './records.js';
import type { PaymentsStorage } from './storage.js';

export function refusalAlert(account: ProviderAccount, error: ProviderError, nowMs: number) {
  if (error.kind !== 'rejected' && error.kind !== 'unauthorized') return null;
  const key = `provider_rejected:${accountId(account)}:${israelDate(nowMs)}`;
  return alertEffect(key, {
    reason: 'provider_rejected', account, checkoutId: null, paymentId: null, detail: error.message.slice(0, 1000),
  }, nowMs);
}

export function providerActivity<Page>(
  storage: PaymentsStorage,
  provider: CheckoutProvider<Page>,
  now: () => number,
  interval: number | false = 100 * DAY
) {
  if (!provider.keepAlive || interval === false) return null;
  if (!provider.account) throw new TypeError('keepAlive requires a provider account');
  if (!Number.isSafeInteger(interval) || interval <= 0) throw new TypeError('keepAliveAfterMs must be a positive integer or false');
  const account = provider.account;
  const id = accountId(account);
  const keepAlive = provider.keepAlive.bind(provider);
  const idleMs = interval;

  async function check(deadlineMs: number, readAtMs: number | null) {
    const previous = await storage.get('providerActivity', id);
    const lastSuccessAtMs = previous?.lastSuccessAtMs ?? null;
    const next: ProviderActivity = {
      type: 'providerActivity', id, version: (previous?.version ?? 0) + 1, lastSuccessAtMs, retryAtMs: null,
    };
    if (readAtMs !== null) {
      if (lastSuccessAtMs === null || readAtMs - lastSuccessAtMs >= DAY) {
        await storage.commit([{ ...next, lastSuccessAtMs: readAtMs }]);
      }
      return;
    }
    const at = now();
    if (at >= deadlineMs || (previous?.retryAtMs != null && at < previous.retryAtMs)) return;
    if (lastSuccessAtMs !== null && at - lastSuccessAtMs < idleMs) return;
    // A versioned claim limits even failed probes to one per day.
    if (!(await storage.commit([{ ...next, retryAtMs: at + DAY }]))) return;
    const result = await keepAlive();
    if (result.ok) {
      await storage.commit([{ ...next, version: next.version + 1, lastSuccessAtMs: now() }]);
      return;
    }
    const alert = refusalAlert(account, result.error, now());
    if (alert) await storage.commit([alert]);
    else throw new Error(result.error.message);
  }

  return { id, check };
}
