/**
 * `unlessExists` against a real Firestore (the emulator): a guard document written while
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
  type Firestore,
  type Timestamp,
} from "firebase-admin/firestore";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  BALANCE_DOC_ID,
  FirestoreCreditRepository,
  GrantBlockedError,
  getUserCreditsCollection,
  getUserTransactionsCollection,
} from "../src";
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

describe.skipIf(!emulator)("unlessExists (emulator)", { timeout: 60_000 }, () => {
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
});
