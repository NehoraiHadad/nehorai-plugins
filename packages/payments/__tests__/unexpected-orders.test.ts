import { expect, it, vi } from 'vitest';
import { DAY } from '../src/core/periods.js';
import { setup } from './subscription-runtime-fixture.js';
import { item, live, now, recheck } from './subscriptions-fixture.js';

const extra = { ...item, id: 'extra', description: 'other' };
const canceled = { ...extra, status: 'canceled' as const, providerStatus: 9 };
const key = 'order_unexpected:extra';

it('resolves only listed unexpected ids with exclusively terminal rows and reopens on reactivation', () => {
  const { subscriber, read } = live();
  const other = { ...extra, id: 'other' };
  const first = recheck(subscriber, read, [item, extra, other]);
  expect(first.attempt).toBeNull();
  expect(first.subscriber.orderAlerts).toContain(key);
  const absent = recheck(first.subscriber, read, [item], now + 2);
  expect(absent.subscriber.orderAlerts).toContain(key);
  const mixed = recheck(absent.subscriber, read, [item, canceled, { ...extra, status: 'unknown' }], now + 3);
  expect(mixed.subscriber.orderAlerts).toContain(key);
  const ended = recheck(mixed.subscriber, read, [item, canceled], now + 4);
  expect(ended.subscriber.orderAlerts).toEqual(['order_unexpected:other']);
  expect(ended.subscriber.subscriptions[0].order?.endedIds).toEqual(first.subscriber.subscriptions[0].order?.endedIds);
  const again = recheck(ended.subscriber, read, [item, extra], now + 5);
  expect(again.subscriber.orderAlerts).toContain(key);
});

it('alerts again when a shared customer list shows an ended order billing without a resume', () => {
  const { subscriber, read } = live();
  const old = subscriber.subscriptions[0];
  const other = structuredClone(old);
  other.sequence = 2;
  other.order!.terms!.reference = 'app:sub:buyer.2';
  other.order!.recurringItemId = 'second';
  subscriber.subscriptions.push(other);
  const second = { ...item, id: 'second', description: other.order!.terms!.reference };
  subscriber.orderAlerts.push('order_unexpected:r');
  const terminal = { ...item, status: 'canceled' as const, providerStatus: 9 };
  old.order!.statusReadAtMs = now + 2;
  const stale = recheck(subscriber, read, [terminal, second]);
  expect(stale.subscriber.orderAlerts).toContain('order_unexpected:r');
  const ended = recheck(stale.subscriber, read, [terminal, second], now + 2);
  expect(ended.subscriber.orderAlerts).not.toContain('order_unexpected:r');
  expect(ended.subscriber.subscriptions[0].order?.state).toBe('ended');
  const again = recheck(ended.subscriber, read, [item, second], now + 3);
  expect(again.subscriber.orderAlerts).toContain('order_unexpected:r');
  expect(again.writes.some(w => w.type === 'effect' && w.task.kind === 'alert' && w.task.alert.reason === 'order_unexpected')).toBe(true);
});

it('polls daily for unexpected orders until the provider confirms cancellation', async () => {
  const f = setup();
  await f.start();
  await f.runtime.requestCancel('buyer', 1, 'user', 'stop');
  await f.sweep();
  f.items.push({ ...extra });
  await f.sweep();
  expect((await f.subscriber()).orderAlerts).toContain(key);
  const list = vi.spyOn(f.provider, 'listOrders');
  for (const status of ['active', 'canceled'] as const) {
    expect((await f.subscriber()).nextCheckAtMs).toBe(f.clock.ms + DAY);
    f.items[1].status = status;
    f.clock.ms += DAY;
    await f.sweep();
    expect(list).toHaveBeenCalledExactlyOnceWith('c');
    list.mockClear();
  }
  expect((await f.subscriber()).orderAlerts).not.toContain(key);
  expect((await f.subscriber()).nextCheckAtMs ?? Infinity).toBeGreaterThan(f.clock.ms + DAY);
  f.clock.ms += DAY;
  await f.sweep();
  expect(list).not.toHaveBeenCalled();
});

it('never alerts on an item that can no longer bill, however often it is listed', () => {
  const { subscriber, read } = live();
  const first = recheck(subscriber, read, [item, canceled]);
  const second = recheck(first.subscriber, read, [item, canceled], now + 2);
  for (const pass of [first, second]) {
    expect(pass.subscriber.orderAlerts).not.toContain(key);
    expect(pass.writes.some(w => w.type === 'effect' && w.task.kind === 'alert' && w.task.alert.reason === 'order_unexpected')).toBe(false);
  }
});
