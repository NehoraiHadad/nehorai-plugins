/**
 * `unlessExists` on every grant path, on a fake Firestore that buffers writes until
 * commit, refuses a read after a write, and re-runs an attempt the way the SDK does.
 * Real contention is covered by `grant-guard.emulator.test.ts`.
 */
import { describe, expect, it, vi } from "vitest";

vi.mock("firebase-admin/firestore", () => ({
  FieldValue: {
    serverTimestamp: () => "SERVER_TS",
  },
}));

import { FirestoreCreditRepository, GrantBlockedError, isCreditError } from "../src";

type Doc = Record<string, unknown>;

const USER = "u1";
const BALANCE = `users/${USER}/credits/balance`;
const GUARD = `erased_subjects/${USER}`;

function makeFakeDb(seed: Record<string, Doc> = {}) {
  const store = new Map<string, Doc>(Object.entries(seed));
  const fake = {
    autoIds: 0,
    reads: [] as string[],
    /** Runs at the next commit, then the attempt is thrown away and run again. */
    conflictOnce: undefined as (() => void) | undefined,
  };
  const docRef = (path: string): any => ({
    path,
    id: path.split("/").pop(),
    collection: (name: string) => collectionRef(`${path}/${name}`),
  });
  const collectionRef = (path: string): any => ({
    doc: (id?: string) => docRef(`${path}/${id ?? `auto-${++fake.autoIds}`}`),
  });
  const db: any = {
    collection: (name: string) => collectionRef(name),
    runTransaction: async (fn: (transaction: unknown) => Promise<unknown>) => {
      for (;;) {
        const writes: Array<[string, Doc]> = [];
        const read = (ref: any) => {
          if (writes.length > 0) throw new Error("read after write");
          fake.reads.push(ref.path);
          const data = store.get(ref.path);
          return {
            id: ref.id,
            exists: data !== undefined,
            data: () => (data ? { ...data } : undefined),
            get: (field: string) => data?.[field],
          };
        };
        const write = (ref: any, data: Doc) => void writes.push([ref.path, data]);
        const result = await fn({
          get: async (ref: any) => read(ref),
          getAll: async (...refs: any[]) => refs.map(read),
          create: write,
          set: write,
          update: (ref: any, data: Doc) => write(ref, { ...store.get(ref.path), ...data }),
        });
        if (fake.conflictOnce) {
          const conflict = fake.conflictOnce;
          fake.conflictOnce = undefined;
          conflict();
          continue;
        }
        for (const [path, data] of writes) store.set(path, data);
        return result;
      }
    },
  };
  return { db, fake, store, guard: docRef(GUARD) };
}

const account = (): Doc => ({
  userId: USER,
  balance: 5,
  bonusCredits: 0,
  reserved: 0,
  tier: "free",
  monthlyLimit: 25,
  monthlyUsed: 0,
  monthlyResetAt: new Date(Date.now() + 86_400_000).toISOString(),
  subscriptionExpiresAt: null,
});

type Guard = { unlessExists?: any };
type Repo = FirestoreCreditRepository;

const idempotent = (repo: Repo, guard: Guard = {}, overrides = {}) =>
  repo.addCreditsIdempotent({
    userId: USER,
    amount: 40,
    description: "Purchase",
    paymentRef: "paypal:1",
    ...overrides,
    ...guard,
  });
const cycle = (repo: Repo, guard: Guard = {}, overrides = {}) =>
  repo.grantSubscriptionCycle({
    userId: USER,
    grantKey: "charge-1",
    tier: "premium",
    credits: 500,
    subscriptionExpiresAt: "2027-02-01T00:00:00.000Z",
    monthlyResetAt: "2027-02-05T00:00:00.000Z",
    description: "Cycle",
    ...overrides,
    ...guard,
  });
const atomic = (repo: Repo, guard?: Guard) =>
  repo.addCreditsAtomic(USER, 40, "Admin grant", undefined, guard);
const initialize = (repo: Repo, guard: Guard = {}) =>
  repo.initializeUserCredits(USER, "free", 0, { signupBonus: 65, ...guard });

/** Each path with the state in which it would otherwise grant. */
const paths: Array<[string, (repo: Repo, guard?: Guard) => Promise<unknown>, boolean]> = [
  ["addCreditsIdempotent", idempotent, true],
  ["grantSubscriptionCycle", cycle, true],
  ["addCreditsAtomic", atomic, true],
  ["initializeUserCredits", initialize, false],
];

describe.each(paths)("%s with unlessExists", (_name, run, hasAccount) => {
  const seed = (): Record<string, Doc> => (hasAccount ? { [BALANCE]: account() } : {});

  it("throws GrantBlockedError and writes nothing when the document exists", async () => {
    const { db, store, guard } = makeFakeDb({ ...seed(), [GUARD]: { startedAtMs: 1 } });
    const before = new Map(store);

    const error = await run(new FirestoreCreditRepository(db), { unlessExists: guard }).catch(
      (caught: unknown) => caught
    );

    expect(error).toBeInstanceOf(GrantBlockedError);
    expect(error).toMatchObject({ name: "GrantBlockedError", guardPath: GUARD });
    expect(isCreditError(error)).toBe(false);
    expect(store).toEqual(before);
  });

  it("grants when the document is absent, with lots on too", async () => {
    for (const lotLedger of ["off", "on"] as const) {
      const guarded = makeFakeDb(seed());
      await run(new FirestoreCreditRepository(guarded.db, { lotLedger }), {
        unlessExists: guarded.guard,
      });

      expect(guarded.fake.reads).toContain(GUARD);
      expect(guarded.store.has(GUARD)).toBe(false);
      const stored = guarded.store.get(BALANCE) as { balance: number; bonusCredits: number };
      expect(stored.balance + stored.bonusCredits).toBeGreaterThan(5);
    }
  });

  it("is refused when the document appears before the commit and the attempt is re-run", async () => {
    const { db, fake, store, guard } = makeFakeDb(seed());
    fake.conflictOnce = () => store.set(GUARD, { startedAtMs: 1 });

    await expect(
      run(new FirestoreCreditRepository(db), { unlessExists: guard })
    ).rejects.toBeInstanceOf(GrantBlockedError);

    expect([...store.keys()]).toEqual(hasAccount ? [BALANCE, GUARD] : [GUARD]);
    if (hasAccount) expect(store.get(BALANCE)).toMatchObject({ balance: 5, bonusCredits: 0 });
  });

  it("without the option, reads no extra document and grants", async () => {
    const { db, fake, store } = makeFakeDb({ ...seed(), [GUARD]: { startedAtMs: 1 } });

    await run(new FirestoreCreditRepository(db));

    expect(fake.reads).not.toContain(GUARD);
    const stored = store.get(BALANCE) as { balance: number; bonusCredits: number };
    expect(stored.balance + stored.bonusCredits).toBeGreaterThan(5);
  });
});

describe("a grant that already landed", () => {
  it.each([
    ["addCreditsIdempotent", idempotent, { amount: 41 }],
    ["grantSubscriptionCycle", cycle, { credits: 501 }],
  ] as const)("%s still answers replayed or conflict", async (_name, run, changed) => {
    const { db, store, guard } = makeFakeDb({ [BALANCE]: account() });
    const repo = new FirestoreCreditRepository(db);
    const option = { unlessExists: guard };
    await run(repo, option);
    store.set(GUARD, { startedAtMs: 1 });
    const landed = new Map(store);

    expect((await run(repo, option)).outcome).toBe("replayed");
    expect((await run(repo, option, changed)).outcome).toBe("conflict");
    expect(store).toEqual(landed);
  });

  it("initializeUserCredits still returns the existing account", async () => {
    const { db, guard } = makeFakeDb({ [BALANCE]: account(), [GUARD]: { startedAtMs: 1 } });

    const credits = await initialize(new FirestoreCreditRepository(db), { unlessExists: guard });

    expect(credits).toMatchObject({ balance: 5, bonusCredits: 0 });
  });
});

describe("a missing account", () => {
  it.each(paths.filter(([, , hasAccount]) => hasAccount))(
    "%s is GrantBlockedError when the document exists, USER_NOT_FOUND otherwise",
    async (_name, run) => {
      const { db, store, guard } = makeFakeDb({ [GUARD]: { startedAtMs: 1 } });
      const repo = new FirestoreCreditRepository(db, { seedMissingAccounts: false });

      await expect(run(repo, { unlessExists: guard })).rejects.toBeInstanceOf(GrantBlockedError);
      store.delete(GUARD);
      await expect(run(repo, { unlessExists: guard })).rejects.toMatchObject({
        code: "USER_NOT_FOUND",
      });
    }
  );
});
