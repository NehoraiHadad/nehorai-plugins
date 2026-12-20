import { claimCheckout, type CheckoutObservation } from './decide.js';
import { accountId, type CheckoutProvider } from './provider.js';
import type { Checkout, ProviderAccount } from './records.js';
import type { DueRun } from './runtime.js';
import type { PaymentsStorage } from './storage.js';

interface Sweep<Page> {
  storage: PaymentsStorage;
  providerFor: (account: ProviderAccount) => CheckoutProvider<Page>;
  read: (checkout: Checkout) => Promise<CheckoutObservation>;
  applyObservation: (checkout: Checkout, observation: CheckoutObservation) => Promise<unknown>;
  onRead: (account: ProviderAccount) => void;
  now: () => number;
  limit: number;
  deadlineMs: number;
  leaseMs: number;
}

export async function sweepCheckouts<Page>(run: DueRun, sweep: Sweep<Page>) {
  const { storage, providerFor, applyObservation, onRead, now, limit, deadlineMs, leaseMs } = sweep;
  const groups = new Map<string, Checkout[]>();
  for (const checkout of await storage.dueCheckouts(now(), limit)) {
    const key = accountId(checkout.account);
    const group = groups.get(key) ?? [];
    group.push(checkout);
    groups.set(key, group);
  }

  function failed({ id }: Checkout, error: unknown) {
    run.errors.push({ id, message: error instanceof Error ? error.message : String(error) });
  }

  for (const group of groups.values()) {
    if (now() >= deadlineMs) return;
    let judge: (checkout: Checkout) => Promise<CheckoutObservation>;
    try {
      const provider = providerFor(group[0].account);
      judge = provider.capabilities?.manualOnly || provider.prepareCapture ? sweep.read : await provider.observe(group);
    } catch (error) {
      for (const checkout of group) failed(checkout, error);
      continue;
    }

    for (const checkout of group) {
      const at = now();
      if (at >= deadlineMs) return;
      try {
        const claim = claimCheckout(checkout, at, leaseMs);
        if (!claim || !(await storage.commit([claim]))) continue;
        const observation = await judge(claim);
        if (observation.status === 'read') onRead(claim.account);
        await applyObservation(claim, observation);
        run.checkouts++;
      } catch (error) {
        failed(checkout, error);
      }
    }
  }
}
