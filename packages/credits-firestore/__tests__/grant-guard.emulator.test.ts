/**
 * Grant guards against a real Firestore (the emulator): a guard document written while
 * the grant's transaction runs either commits after the grant or refuses it.
 *
 * Run with `pnpm test:emulator` (needs Java for the emulator). Skipped when
 * FIRESTORE_EMULATOR_HOST is unset, so `pnpm test` stays hermetic.
 */
import { randomUUID } from "node:crypto";
import { deleteApp, initializeApp, type App } from "firebase-admin/app";
import {
  getFirestore,
  type DocumentReference,
  type DocumentSnapshot,
  type Transaction,
  type Firestore,
  type Timestamp,
} from "firebase-admin/firestore";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  BALANCE_DOC_ID,
  FirestoreCreditRepository,
  GrantBlockedError,
  getUserCreditsCollection,
  getUserTransactionsCollection,
} from "../src";
import { getUserLotsCollection } from "../src/repository/lots.js";
import { getUserJournalCollection } from "../src/repository/journal.js";
import { retryEmulatorClosedTransactions } from "./emulator-transactions.js";

const emulator = process.env.FIRESTORE_EMULATOR_HOST;

type Grant = (repo: FirestoreCreditRepository, userId: string, guard: DocumentReference) => Promise<unknown>;

const paths: Array<{ name: string; hasAccount: boolean; grant: Grant }> = [
  {
    name: "addCreditsIdempotent",
    hasAccount: true,
    grant: (repo, userId, unlessExists) =>
      repo.addCreditsIdempotent({
        userId,
        amount: 40,
        description: "Purchase",
        paymentRef: `paypal:${userId}`,
        unlessExists,
      }),
  },
  {
    name: "grantSubscriptionCycle",
    hasAccount: true,
    grant: (repo, userId, unlessExists) =>
      repo.grantSubscriptionCycle({
        userId,
        grantKey: `cycle/${userId}`,
        tier: "premium",
        credits: 500,
        subscriptionExpiresAt: "2027-02-01T00:00:00.000Z",
        monthlyResetAt: "2027-02-05T00:00:00.000Z",
        description: "Cycle",
        unlessExists,
      }),
  },
  {
    name: "addCreditsAtomic",
    hasAccount: true,
    grant: (repo, userId, unlessExists) =>
      repo.addCreditsAtomic(userId, 40, "Admin grant", undefined, { unlessExists }),
  },
  {
    name: "initializeUserCredits",
    hasAccount: false,
    grant: (repo, userId, unlessExists) =>
      repo.initializeUserCredits(userId, "free", 0, { signupBonus: 65, unlessExists }),
  },
];

describe.skipIf(!emulator)("grant guards (emulator)", { timeout: 60_000 }, () => {
  let app: App;
  let db: Firestore;

  beforeAll(() => {
    app = initializeApp({ projectId: "credits-firestore-test" }, `grant-guard-${randomUUID()}`);
    db = retryEmulatorClosedTransactions(getFirestore(app));
  });

  afterAll(async () => {
    await deleteApp(app);
  });

  const balanceRef = (userId: string) => getUserCreditsCollection(db, userId).doc(BALANCE_DOC_ID);

  async function setup(hasAccount: boolean) {
    const userId = `user-${randomUUID()}`;
    if (hasAccount) await new FirestoreCreditRepository(db).initializeUserCredits(userId, "free", 0);
    return { userId, guard: db.collection("erased_subjects").doc(userId) };
  }

  /** A repository whose transactions run `onGuardRead` around the read of the guard. */
  function staged(guard: DocumentReference, onGuardRead: (read: () => Promise<any>) => Promise<any>) {
    const wrapped = {
      collection: (path: string) => db.collection(path),
      runTransaction: (fn: (transaction: any) => Promise<unknown>, options?: any) =>
        db.runTransaction((transaction: any) => {
          const get = transaction.get.bind(transaction);
          transaction.get = (ref: any) =>
            ref.path === guard.path ? onGuardRead(() => get(ref)) : get(ref);
          return fn(transaction);
        }, options),
    };
    return new FirestoreCreditRepository(wrapped as unknown as Firestore);
  }

  /** Whether the grant landed, checked to be all or nothing. */
  async function landed(userId: string, hasAccount: boolean): Promise<boolean> {
    const balance = await balanceRef(userId).get();
    const journal = await getUserJournalCollection(db, userId).get();
    const rows = await getUserTransactionsCollection(db, userId).get();
    const total = (balance.get("balance") ?? 0) + (balance.get("bonusCredits") ?? 0);
    if (total > 0) {
      expect(journal.size).toBe(1);
      return true;
    }
    expect(balance.exists).toBe(hasAccount);
    expect(journal.size).toBe(0);
    expect(rows.size).toBe(0);
    return false;
  }

  /** The rule itself: a grant that landed was committed no later than the guard document. */
  async function expectGuardHeld(
    grant: PromiseSettledResult<unknown>,
    userId: string,
    guard: DocumentReference,
    hasAccount: boolean
  ) {
    if (await landed(userId, hasAccount)) {
      expect(grant.status).toBe("fulfilled");
      const grantedAt = (await balanceRef(userId).get()).updateTime as Timestamp;
      const guardedAt = (await guard.get()).createTime as Timestamp;
      expect(grantedAt.valueOf() <= guardedAt.valueOf()).toBe(true);
    } else {
      expect(grant).toMatchObject({ status: "rejected", reason: expect.any(GrantBlockedError) });
    }
  }

  describe.each(paths)("$name", ({ hasAccount, grant }) => {
    it("writes nothing when the document exists, and grants once it is gone", async () => {
      const repo = new FirestoreCreditRepository(db);
      const { userId, guard } = await setup(hasAccount);
      await guard.create({ startedAtMs: 1 });

      await expect(grant(repo, userId, guard)).rejects.toMatchObject({
        name: "GrantBlockedError",
        guardPath: guard.path,
      });
      expect(await landed(userId, hasAccount)).toBe(false);

      await guard.delete();
      await grant(repo, userId, guard);
      expect(await landed(userId, hasAccount)).toBe(true);
    });

    it("is refused by a document created after its transaction began", async () => {
      const { userId, guard } = await setup(hasAccount);
      let created = false;
      const repo = staged(guard, async (read) => {
        if (!created) {
          created = true;
          await guard.create({ startedAtMs: 1 });
        }
        return read();
      });

      await expect(grant(repo, userId, guard)).rejects.toBeInstanceOf(GrantBlockedError);
      expect(await landed(userId, hasAccount)).toBe(false);
    });

    it("never commits after a document created between its read and its commit", async () => {
      const { userId, guard } = await setup(hasAccount);
      let creating: Promise<unknown> | undefined;
      const repo = staged(guard, async (read) => {
        const snapshot = await read();
        if (!creating) {
          creating = guard.create({ startedAtMs: 1 });
          // Not awaited: Firestore may hold this write until the grant's transaction ends.
          await Promise.race([creating, new Promise((resolve) => setTimeout(resolve, 300))]);
        }
        return snapshot;
      });

      const [result] = await Promise.allSettled([grant(repo, userId, guard)]);
      await creating;

      await expectGuardHeld(result, userId, guard, hasAccount);
    });

    it("holds in an unstaged race", async () => {
      const repo = new FirestoreCreditRepository(db);
      for (let round = 0; round < 10; round++) {
        const { userId, guard } = await setup(hasAccount);

        const [result, creation] = await Promise.allSettled([
          grant(repo, userId, guard),
          new Promise((resolve) => setTimeout(resolve, round)).then(() =>
            guard.create({ startedAtMs: 1 })
          ),
        ]);

        expect(creation.status).toBe("fulfilled");
        await expectGuardHeld(result, userId, guard, hasAccount);
      }
    });
  });

  it.each(paths.slice(0, 2))("$name: a retry after it landed is replayed", async ({ grant }) => {
    const repo = new FirestoreCreditRepository(db);
    const { userId, guard } = await setup(true);
    await grant(repo, userId, guard);
    await guard.create({ startedAtMs: 1 });

    expect(await grant(repo, userId, guard)).toMatchObject({ outcome: "replayed" });
    expect((await getUserJournalCollection(db, userId).get()).size).toBe(1);
  });

  it("checkGrant retries and refuses a saved answer committed outside the grant", async () => {
    const userId = randomUUID();
    const delivery = db.collection("deliveries").doc(userId);
    const answer = db.collection("attempts").doc(userId);
    await delivery.create({ delivered: false });
    const refusal = new Error("attempt refused");
    const seen: boolean[] = [];
    let retrying!: () => void;
    let resume!: () => void;
    const retry = new Promise<void>(resolve => { retrying = resolve; });
    const saved = new Promise<void>(resolve => { resume = resolve; });
    let attempts = 0;
    const store = {
      collection: (path: string) => db.collection(path),
      runTransaction: (run: (tx: Transaction) => Promise<unknown>) =>
        db.runTransaction(async tx => {
          if (++attempts > 1) {
            retrying();
            await saved;
          }
          return run(tx);
        }),
    } as unknown as Firestore;
    const grant = () => new FirestoreCreditRepository(store).addCreditsIdempotent({
      userId, paymentRef: userId, amount: 40, description: "Pack",
      alsoUpdate: { ref: delivery, data: { delivered: true } },
      async checkGrant(tx) {
        const refused = (await tx.get(answer)).exists;
        seen.push(refused);
        if (refused) throw refusal;
      },
    });

    // Hold a read lock on the delivery so the grant cannot update it. Let
    // Firestore retry the grant, then save the refusal before the retry reads.
    let granting: ReturnType<typeof grant> | undefined;
    try {
      await db.runTransaction(async tx => {
        expect((await tx.get(delivery)).get("delivered")).toBe(false);
        granting ??= grant();
        await Promise.race([retry, granting.then(() => { throw Error("Grant committed before retry"); })]);
        tx.create(answer, { refused: true });
      });
    } finally {
      resume();
    }
    await expect(granting).rejects.toBe(refusal);
    expect(attempts).toBeGreaterThan(1);
    expect(seen).toEqual([false, true]);
    expect((await answer.get()).exists).toBe(true);
    expect((await delivery.get()).get("delivered")).toBe(false);
    expect(await landed(userId, false)).toBe(false);
  });

  describe("onlyIf and a refund", () => {
    async function payment() {
      const userId = randomUUID();
      const ref = db.collection("deliveries").doc(userId);
      await ref.create({ refunded: false, delivered: false });
      const allowed = (snap: DocumentSnapshot) => snap.get("refunded") === false;
      // The app's earlier decision can become stale while this worker is paused.
      expect(await db.runTransaction(async tx => allowed(await tx.get(ref)))).toBe(true);

      const allow = vi.fn(allowed);
      function grant(store = db, guarded = true) {
        return new FirestoreCreditRepository(store, { lotLedger: "on" }).addCreditsIdempotent({
          userId, paymentRef: userId, description: "Pack", amount: 40,
          options: { lot: { funding: "paid", valueMicros: 1000 } },
          onlyIf: guarded ? { ref, allow } : undefined,
          alsoUpdate: { ref, data: { delivered: true } },
        });
      }

      function refund(afterRead?: () => Promise<void>) {
        return db.runTransaction(async tx => {
          const before = await tx.get(ref);
          await afterRead?.();
          tx.update(ref, { refunded: true });
          return before.get("delivered");
        });
      }

      async function expectNoGrant() {
        expect((await ref.get()).data()).toEqual({ refunded: true, delivered: false });
        expect(await landed(userId, false)).toBe(false);
        expect((await getUserLotsCollection(db, userId).get()).empty).toBe(true);
      }
      return { userId, allow, grant, refund, expectNoGrant };
    }

    it("refuses a stale decision after the refund commits", async () => {
      const { grant, refund, expectNoGrant } = await payment();
      expect(await refund()).toBe(false);
      await expect(grant()).rejects.toMatchObject({ guard: "onlyIf" });
      await expectNoGrant();
    });

    it("without onlyIf the stale worker delivers the refunded payment", async () => {
      const { userId, grant, refund } = await payment();
      expect(await refund()).toBe(false);
      expect((await grant(db, false)).outcome).toBe("created");
      expect(await landed(userId, false)).toBe(true);
      expect((await getUserLotsCollection(db, userId).get()).size).toBe(1);
    });

    it("re-reads the refund on a real transaction retry", async () => {
      const { grant, refund, allow, expectNoGrant } = await payment();
      let attempts = 0;
      let retrying!: () => void;
      let resume!: () => void;
      const retry = new Promise<void>(resolve => { retrying = resolve; });
      const refunded = new Promise<void>(resolve => { resume = resolve; });
      const store = {
        collection: (path: string) => db.collection(path),
        runTransaction: (run: (tx: Transaction) => Promise<unknown>) =>
          db.runTransaction(async tx => {
            if (++attempts > 1) {
              retrying();
              await refunded;
            }
            return run(tx);
          }),
      } as unknown as Firestore;

      // The refund holds a read lock. The grant can read the same document,
      // but its alsoUpdate cannot commit until the refund releases that lock.
      // Only the SDK/emulator may retry the grant. Do not inject a conflict.
      let granting: ReturnType<typeof grant> | undefined;
      try {
        expect(await refund(async () => {
          granting ??= grant(store);
          await Promise.race([retry, granting.then(() => { throw Error("Grant committed before retry"); })]);
        })).toBe(false);
      } finally {
        resume();
      }
      await expect(granting).rejects.toMatchObject({ guard: "onlyIf" });
      expect(attempts).toBeGreaterThan(1);
      const seen = allow.mock.calls.map(([snap]) => snap.get("refunded"));
      expect(seen[0]).toBe(false);
      expect(seen.length).toBeGreaterThan(1);
      expect(seen.slice(1).every(value => value === true)).toBe(true);
      await expectNoGrant();
    });

    it("the refund sees the delivery when the grant commits first", async () => {
      const { userId, grant, refund } = await payment();
      expect((await grant()).outcome).toBe("created");
      expect(await refund()).toBe(true);
      expect((await grant()).outcome).toBe("replayed");
      expect(await landed(userId, false)).toBe(true);
      expect((await getUserLotsCollection(db, userId).get()).size).toBe(1);
    });
  });
});
