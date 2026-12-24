import type { MutationResult, ReadResult } from '../types/provider-result.js';
import type { OpenedPage } from './checkout.js';
import type { CheckoutObservation } from './decide.js';
import type { Checkout, ProviderAccount } from './records.js';

export const accountId = (account: ProviderAccount) => `${account.provider}:${account.merchantAccount}`;

/**
 * What the core needs of a provider that sells through a hosted page. Each provider's package
 * supplies one per merchant account; the core and the apps never see the provider's own shapes.
 *
 * `Page` is what the provider shows on the page and nothing the decision depends on: the buyer's
 * name, the lines, the return address.
 */
export interface CheckoutProvider<Page> {
  /** Providers with expiring credentials supply both the account and a cheap authenticated read. */
  readonly account?: ProviderAccount;
  readonly capabilities?: { manualOnly?: boolean; webhookId?: string };
  prepareCapture?(checkout: Checkout): Promise<{
    evidence?: import('./records.js').ReturnEvidence;
    capture?: () => Promise<MutationResult<{ paymentId: string }>>;
  }>;
  keepAlive?(): Promise<ReadResult<void>>;

  /**
   * Open the page for `checkout`: its reference, its order's amount and currency, payable until
   * about `checkout.page.expiresAtMs`. Called once per checkout, after it was committed.
   * A page of a `subscription_first` order must leave the provider able to charge the renewals.
   * It never throws: a lost answer is `unknown_outcome`.
   */
  openPage(checkout: Checkout, page: Page): Promise<MutationResult<OpenedPage>>;

  /**
   * Read the account listing once. The returned function reads details only for the given
   * checkout from this batch. Stamp each observation when its listing began. Never throw.
   * Report failed reads as `unreadable` and preserve each reference's own evidence and window.
   */
  observe(checkouts: readonly Checkout[]): Promise<(checkout: Checkout) => Promise<CheckoutObservation>>;
}
