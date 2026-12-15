import assert from 'node:assert/strict';
import { MINUTE, type Party } from './storage-world.js';
import { type SubscriptionWorld, purchase, type Job } from './subscription-world.js';
import { february } from './sumit-world.js';
type World = SubscriptionWorld;
export type Setup = (w: World) => Promise<void>;
export type Race = (w: World) => Party[];
export const settle: Job = (r) => r.settle('first.1');
export const click: Job = (r) => r.subscribe(purchase);
export const stop: Job = (r) => r.requestCancel('buyer', 1, 'user', 'stop');
export const erase: Job = (r) => r.requestErasure('buyer');
export const scans: Race = (w) => [
  w.run(w.runDueJob, ['listPayments', 'scan', 'duePending', 'getPayment', 'payment', 'periodPaid']),
  w.run(w.runDueJob, ['listPayments', 'scan', 'getPayment']),
];
export const orders: Race = (w) => [
  w.run(w.runDueJob, ['dueSubscribers', 'attempt', 'createOrder', 'cancelOrder', 'listOrders']),
  w.run(w.runDueJob, ['dueSubscribers', 'createOrder', 'cancelOrder', 'listOrders']),
];
export const returns: Race = (w) => [
  w.run(settle, ['observe', 'checkout', 'subscriber', 'periodPaid']),
  w.run(w.runDueJob, ['observe', 'subscriber', 'createOrder']),
];
export const open: Setup = async (w) => {
  await click(w.runtime());
  w.pay();
  w.advance(w.nowMs + 5 * MINUTE);
};
export const live: Setup = async (w) => {
  await w.start();
  w.advance(february);
};
export const paid: Setup = async (w) => {
  assert.equal((await w.first()).periods.length, 1);
  assert.equal(w.pages, 1);
};
export const renewed: Setup = async (w) => {
  assert.equal((await w.first()).periods.length, 2);
};
export type DefineStory = (name: string, setup: Setup, race: Race, check: Setup) => void;
