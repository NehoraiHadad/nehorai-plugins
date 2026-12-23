import type { Transaction } from "firebase-admin/firestore";
/**
 * Grant guards on every grant path, on a fake Firestore that buffers writes until
 * commit, refuses a read after a write, and re-runs an attempt the way the SDK does.
 * Real contention is covered by `grant-guard.emulator.test.ts`.
 */
import { describe, expect, it, vi } from "vitest";

vi.mock("firebase-admin/firestore", () => ({
  FieldValue: {
    serverTimestamp: () => "SERVER_TS",
  },
}));

import { FirestoreCreditRepository, GrantBlockedError, type GrantGuardOptions, isCreditError } from "../src";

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

type Guard = GrantGuardOptions;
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
    expect(error).toMatchObject({ name: "GrantBlockedError", guardPath: GUARD, guard: "unlessExists" });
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

const guardedPaths: typeof paths = [
  ...paths,
  ["ordered cycle", (repo, guard) => cycle(repo, guard, { order: { sequence: 1, period: 0 } }), true],
];

describe.each(guardedPaths)("%s with onlyIf", (name, run, hasAccount) => {
  const setup = () => {
    const seed: Record<string, Doc> = { [GUARD]: { reversed: false } };
    if (hasAccount) seed[BALANCE] = account();
    const fixture = makeFakeDb(seed);
    return { ...fixture, repo: new FirestoreCreditRepository(fixture.db, { lotLedger: "on" }) };
  };

  it("requires literal true and writes nothing on refusal", async () => {
    const { repo, store, guard } = setup();
    const before = new Map(store);
    for (const value of [false, 1, undefined]) {
      const error = await run(repo, { onlyIf: { ref: guard, allow: () => value as boolean } }).catch(e => e);
      expect(error).toBeInstanceOf(GrantBlockedError);
      expect(error).toMatchObject({ guard: "onlyIf", guardPath: GUARD });
      expect(store).toEqual(before);
    }
  });

  it("honours both guards and passes the snapshot", async () => {
    const { repo, db, store, guard } = setup();
    const unlessExists = db.collection("deleted").doc(USER);
    const options: Guard = { unlessExists, onlyIf: { ref: guard, allow: snap => snap.get("reversed") === false } };
    store.set(unlessExists.path, {});
    const before = new Map(store);
    if (name === "ordered cycle") expect(await run(repo, options)).toBe("blocked");
    else await expect(run(repo, options)).rejects.toMatchObject({ guard: "unlessExists" });
    expect(store).toEqual(before);
    store.delete(unlessExists.path);
    await run(repo, options);
    const stored = store.get(BALANCE) as { balance: number; bonusCredits: number };
    expect(stored.balance + stored.bonusCredits).toBeGreaterThan(5);
  });

  it("propagates the predicate's own error unchanged", async () => {
    const { repo, guard, store } = setup();
    const before = new Map(store);
    const failure = new GrantBlockedError("from-the-caller");
    await expect(run(repo, { onlyIf: { ref: guard, allow: () => { throw failure; } } })).rejects.toBe(failure);
    expect(store).toEqual(before);
  });
});

it("passes a missing document to the predicate", async () => {
  const { db, guard } = makeFakeDb();
  const allow = vi.fn(snap => !snap.exists);
  await idempotent(new FirestoreCreditRepository(db), { onlyIf: { ref: guard, allow } });
  expect(allow).toHaveBeenCalledWith(expect.objectContaining({ exists: false }));
});

it("reads the same document it updates and checks it again on retry", async () => {
  const { db, fake, guard, store } = makeFakeDb({ [GUARD]: { reversed: false } });
  const repo = new FirestoreCreditRepository(db, { lotLedger: "on" });
  const options: Guard = { onlyIf: { ref: guard, allow: snap => snap.get("reversed") === false } };
  const extra = {
    options: { lot: { funding: "paid", valueMicros: 1000 } },
    alsoUpdate: { ref: guard, data: { delivered: true } },
  };
  fake.conflictOnce = () => store.set(GUARD, { reversed: true });
  await expect(idempotent(repo, options, extra)).rejects.toMatchObject({ guard: "onlyIf" });
  expect(fake.reads.filter(path => path === GUARD)).toHaveLength(2);
  expect(store).toEqual(new Map([[GUARD, { reversed: true }]]));
});

describe("a grant that already landed", () => {
  it.each([
    ["addCreditsIdempotent", idempotent, { amount: 41 }],
    ["grantSubscriptionCycle", cycle, { credits: 501 }],
  ] as const)("%s still answers replayed or conflict", async (_name, run, changed) => {
    const { db, store, guard } = makeFakeDb({ [BALANCE]: account() });
    const repo = new FirestoreCreditRepository(db);
    const allow = vi.fn(() => true);
    const option = { unlessExists: guard, onlyIf: { ref: guard, allow } };
    await run(repo, option);
    store.set(GUARD, { startedAtMs: 1 });
    const landed = new Map(store);

    expect((await run(repo, option)).outcome).toBe("replayed");
    expect((await run(repo, option, changed)).outcome).toBe("conflict");
    expect(allow).toHaveBeenCalledTimes(1);
    expect(store).toEqual(landed);
  });

  it("ordered cycles replay before either guard", async () => {
    const { db, guard, fake } = makeFakeDb({ [BALANCE]: account() });
    const repo = new FirestoreCreditRepository(db);
    const order = { order: { sequence: 1, period: 0 } };
    expect(await cycle(repo, {}, order)).toBe("granted");
    expect(await cycle(repo, { onlyIf: { ref: guard, allow: () => false } }, order)).toBe("granted");
    expect(fake.reads).not.toContain(GUARD);
  });

  it("initializeUserCredits still returns the existing account", async () => {
    const { db, guard } = makeFakeDb({ [BALANCE]: account(), [GUARD]: { startedAtMs: 1 } });

    const allow = vi.fn(() => false);
    const credits = await initialize(new FirestoreCreditRepository(db), { onlyIf: { ref: guard, allow }, unlessExists: guard });
    expect(allow).not.toHaveBeenCalled();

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

describe("addCreditsIdempotent checkGrant", () => {
  it("awaits one check per attempt before writes and skips replay and conflict", async () => {
    const { db, fake, guard, store } = makeFakeDb();
    const repo = new FirestoreCreditRepository(db);
    const seen: boolean[] = [];
    const checkGrant = vi.fn(async (tx: Transaction) => {
      await Promise.resolve();
      seen.push((await tx.get(guard)).exists);
    });
    fake.conflictOnce = () => store.set(GUARD, { reviewed: true });
    expect((await idempotent(repo, {}, { checkGrant })).outcome).toBe("created");
    expect(seen).toEqual([false, true]);
    expect((await idempotent(repo, {}, { checkGrant })).outcome).toBe("replayed");
    expect((await idempotent(repo, {}, { checkGrant, amount: 50 })).outcome).toBe("conflict");
    expect(checkGrant).toHaveBeenCalledTimes(2);
    expect(store.get(BALANCE)?.bonusCredits).toBe(40);
  });

  it("propagates the same refusal and leaves the balance, lots, journal and caller untouched", async () => {
    const { db, guard, store } = makeFakeDb({ [GUARD]: { delivered: false } });
    const repo = new FirestoreCreditRepository(db, { lotLedger: "on" });
    const before = new Map(store);
    const refusal = new Error("attempt refused");
    const checkGrant = async (tx: Transaction) => {
      await tx.get(guard);
      throw refusal;
    };
    await expect(idempotent(repo, { onlyIf: { ref: guard, allow: () => true } }, {
      checkGrant,
      options: { lot: { funding: "paid", valueMicros: 1000 } },
      alsoUpdate: { ref: guard, data: { delivered: true } },
    })).rejects.toBe(refusal);
    expect(store).toEqual(before);
  });

  it("honours the existing guards before checkGrant", async () => {
    const { db, guard } = makeFakeDb({ [GUARD]: {} });
    const repo = new FirestoreCreditRepository(db);
    const checkGrant = vi.fn(async () => {});
    await expect(idempotent(repo, { unlessExists: guard }, { checkGrant })).rejects.toBeInstanceOf(GrantBlockedError);
    await expect(idempotent(repo, { onlyIf: { ref: guard, allow: () => false } }, { checkGrant }))
      .rejects.toBeInstanceOf(GrantBlockedError);
    expect(checkGrant).not.toHaveBeenCalled();
  });
});

describe("grantSubscriptionCycle checkGrant", () => {
  const ordered = { order: { sequence: 1, period: 0 }, lot: { funding: "paid", valueMicros: 1000 } } as const;
  const orderedCycle = (repo: FirestoreCreditRepository, guards: Partial<GrantGuardOptions>, checkGrant: (tx: Transaction) => Promise<void>) =>
    cycle(repo, guards, { ...ordered, checkGrant });

  it("awaits one check per attempt before writes and skips a replay", async () => {
    const { db, fake, guard, store } = makeFakeDb({ [BALANCE]: account() });
    const repo = new FirestoreCreditRepository(db);
    const seen: boolean[] = [];
    const checkGrant = vi.fn(async (tx: Transaction) => {
      await Promise.resolve();
      seen.push((await tx.get(guard)).exists);
    });
    fake.conflictOnce = () => store.set(GUARD, { reviewed: true });
    expect(await orderedCycle(repo, {}, checkGrant)).toBe("granted");
    expect(seen).toEqual([false, true]);
    expect(await orderedCycle(repo, {}, checkGrant)).toBe("granted");
    expect(checkGrant).toHaveBeenCalledTimes(2);
  });

  it("propagates the refusal with nothing written, after the other guards", async () => {
    const { db, guard, store } = makeFakeDb({ [BALANCE]: account(), [GUARD]: {} });
    const repo = new FirestoreCreditRepository(db, { lotLedger: "on" });
    const before = new Map(store);
    const refusal = new Error("payment refused");
    const checkGrant = vi.fn(async () => { throw refusal; });
    expect(await orderedCycle(repo, { unlessExists: guard }, checkGrant)).toBe("blocked");
    expect(checkGrant).not.toHaveBeenCalled();
    await expect(orderedCycle(repo, {}, checkGrant)).rejects.toBe(refusal);
    expect(store).toEqual(before);
  });
});
