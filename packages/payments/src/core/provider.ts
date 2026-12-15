import type { MutationResult } from '../types/provider-result.js';
import type { OpenedPage } from './checkout.js';
import type { CheckoutObservation } from './decide.js';
import type { Checkout } from './records.js';

/**
 * What the core needs of a provider that sells through a hosted page. Each provider's package
 * supplies one per merchant account; the core and the apps never see the provider's own shapes.
 *
 * `Page` is what the provider shows on the page and nothing the decision depends on: the buyer's
 * name, the lines, the return address.
 */
export interface CheckoutProvider<Page> {
  /**
   * Open the page for `checkout`: its reference, its order's amount and currency, payable until
   * about `checkout.page.expiresAtMs`. Called once per checkout, after it was committed.
   * It never throws: a lost answer is `unknown_outcome`.
   */
  openPage(checkout: Checkout, page: Page): Promise<MutationResult<OpenedPage>>;

  /** Every payment carrying the checkout's reference. It never throws: a failed read is `unreadable`. */
  observe(checkout: Checkout): Promise<CheckoutObservation>;
}
