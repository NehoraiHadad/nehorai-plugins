import { expect, it } from 'vitest';
import { openSubscription, orderAnswer, requestErasure } from '../src/core/index.js';
import { providerOk } from '../src/types/provider-result.js';
import { activate, feb, input, item, live, policy, recheck } from './subscriptions-fixture.js';

const second = { ...item, id: 'second' };
const ended = { ...item, status: 'ended' as const, providerStatus: 1 };
const quiet = (result: ReturnType<typeof recheck>) =>
  result.writes.some(w => w.type === 'effect' && w.task.kind === 'provider_quiet');

it('requires terminal evidence for each duplicate even across gaps and changed descriptions', () => {
  const { subscriber, read } = activate();
  const ambiguous = recheck(subscriber, read, [item, second], feb);
  expect(openSubscription({ ...input, subscriber: ambiguous.subscriber, nowMs: feb })).toBeNull();
  const erased = requestErasure({ ...input, subscriber: ambiguous.subscriber, nowMs: feb }, policy)!;
  let current = erased.subscriber;
  for (const items of [[], [item], [ended], [second]]) {
    const next = recheck(current, read, items, feb + 1);
    expect(next.attempt).toBeNull();
    expect(quiet(next)).toBe(false);
    current = next.subscriber;
  }
  const last = [{ ...ended, id: second.id, description: 'changed' }];
  expect(quiet(recheck(current, read, last, feb + 2))).toBe(true);
  const closed = recheck(ambiguous.subscriber, read, [ended, ...last], feb + 2);
  expect(openSubscription({ ...input, subscriber: closed.subscriber, nowMs: feb + 2 })).toBeTruthy();
});

it('recovers old unresolved ids from alerts when the list no longer contains them', () => {
  const { subscriber, read } = live();
  const legacy = recheck(subscriber, read, [item, second], feb).subscriber;
  delete legacy.subscriptions[0].order!.observedIds;
  const erased = requestErasure({ ...input, subscriber: legacy, nowMs: feb }, policy)!;
  const missing = recheck(erased.subscriber, read, [ended], feb + 1);
  expect(quiet(missing)).toBe(false);
  expect(quiet(recheck(missing.subscriber, read, [{ ...ended, id: second.id }], feb + 2))).toBe(true);
});

it('keeps ambiguous reads when the create response arrives late', () => {
  const { subscriber, read, attempt } = activate();
  const ambiguous = recheck(subscriber, read, [item, second], feb);
  const late = orderAnswer(ambiguous.subscriber, attempt!, providerOk({ recurringItemId: item.id }), feb + 1, policy);
  expect(late.subscriber.subscriptions[0].order).toMatchObject({
    state: 'unresolved', recurringItemId: null, observedIds: [item.id, second.id],
  });
});

it('keeps the missing bound id and treats an unknown replacement as possibly billing', () => {
  const { subscriber, read } = live();
  const erased = requestErasure({ ...input, subscriber, nowMs: feb }, policy)!;
  const changed = recheck(erased.subscriber, read, [{ ...second, status: 'unknown' }], feb);
  expect(changed.attempt).toBeNull();
  expect(quiet(recheck(changed.subscriber, read, [ended], feb + 1))).toBe(false);
  expect(quiet(recheck(changed.subscriber, read, [{ ...ended, id: second.id }], feb + 1))).toBe(false);
});
