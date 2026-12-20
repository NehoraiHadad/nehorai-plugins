import { accountId, type CheckoutProvider } from './provider.js';
import { providerActivity } from './provider-activity.js';
import type { ProviderAccount } from './records.js';
import type { PaymentsOptions } from './runtime.js';

// PayPal's money rules survive merchant rotation, even without a live adapter.
const manualKind = (account: ProviderAccount) => account.provider === 'paypal';

export function checkoutRegistry<Page>(options: PaymentsOptions<Page>, now: () => number) {
  const { storage } = options;
  const registry = new Map<string, CheckoutProvider<Page>>();
  const activities = [];
  for (const provider of options.providers ?? [options.provider]) {
    if (
      provider.capabilities?.manualOnly &&
      (!provider.account || !provider.capabilities.webhookId?.trim() || !options.refunds?.reversed)
    )
      throw TypeError('Manual provider needs account, webhookId and reversed handler');
    if (!provider.account && options.providers) throw new TypeError('Registry requires provider accounts');
    if (provider.account) {
      const key = accountId(provider.account);
      if (registry.has(key)) throw new TypeError('Duplicate provider account');
      registry.set(key, provider);
    }
    const activity = providerActivity(storage, provider, now, options.keepAliveAfterMs);
    if (activity) activities.push(activity);
  }

  function lookup(account: ProviderAccount) {
    if (!manualKind(account) && options.provider && !options.provider.capabilities?.manualOnly && !options.provider.prepareCapture)
      return options.provider;
    return registry.get(accountId(account));
  }

  function providerFor(account: ProviderAccount) {
    const provider = lookup(account);
    if (!provider) throw new TypeError('Unknown provider account');
    return provider;
  }
  const manual = (account: ProviderAccount) => manualKind(account) || !!lookup(account)?.capabilities?.manualOnly;
  return { activities, providerFor, lookup, manual };
}
