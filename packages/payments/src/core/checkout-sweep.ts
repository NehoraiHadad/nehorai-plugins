import { claimCheckout, type CheckoutObservation } from './decide.js';
import { accountId, type CheckoutProvider } from './provider.js';
import type { Checkout, ProviderAccount } from './records.js';
import type { DueRun } from './runtime.js';
import type { PaymentsStorage } from './storage.js';

interface Sweep<Page> {
  storage: PaymentsStorage;
  provider: CheckoutProvider<Page>;
  applyObservation: (checkout: Checkout, observation: CheckoutObservation) => Promise<unknown>;
  onRead: (account: ProviderAccount) => void;
  now: () => number;
  limit: number;
  deadlineMs: number;
  leaseMs: number;
}

export async function sweepCheckouts<Page>(run: DueRun, sweep: Sweep<Page>) {
  const { storage, provider, applyObservation, onRead, now, limit, deadlineMs, leaseMs } = sweep;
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
    const claimed: Checkout[] = [];
    for (const checkout of group) {
      const at = now();
      if (at >= deadlineMs) break;
      try {
        const claim = claimCheckout(checkout, at, leaseMs);
        if (claim && (await storage.commit([claim]))) claimed.push(claim);
      } catch (error) {
        failed(checkout, error);
      }
    }
    if (!claimed.length) continue;

    // Once leased, finish the whole group even if the deadline passes during a claim or read.
    let observations: CheckoutObservation[];
    try {
      observations = await provider.observe(claimed);
      if (observations.length !== claimed.length) throw Error('Expected one observation per checkout');
    } catch (error) {
      for (const checkout of claimed) failed(checkout, error);
      continue;
    }
    if (observations.some(o => o?.status === 'read')) onRead(claimed[0].account);
    for (const [index, checkout] of claimed.entries()) {
      try {
        await applyObservation(checkout, observations[index]);
        run.checkouts++;
      } catch (error) {
        failed(checkout, error);
      }
    }
  }
}
