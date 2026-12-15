import { expectTypeOf, it } from 'vitest';
import type { EffectTask, PaymentsOptions, SubscriptionOptions } from '../src/core/index.js';
it('excludes unknown effects and requires subscription handlers', () => {
  expectTypeOf<'unknown' extends EffectTask['kind'] ? true : false>().toEqualTypeOf<false>();
  type Enabled = Extract<PaymentsOptions<object>, { subscriptions: SubscriptionOptions }>;
  expectTypeOf<undefined extends Enabled['subscriptionHandlers'] ? true : false>().toEqualTypeOf<false>();
});
