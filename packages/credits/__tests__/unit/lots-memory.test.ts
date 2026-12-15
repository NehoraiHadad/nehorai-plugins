/**
 * The lot ledger on the in-memory adapter: every writer keeps the lots equal to the
 * account, commits record what paid for them, and reversals take back what a lot holds.
 *
 * The Firestore adapter runs the same scenarios against the emulator
 * (`credits-firestore/__tests__/lots.emulator.test.ts`).
 */
import { checkLotValue } from "../helpers/lot-value.js";
import { lotContract } from "../helpers/lot-contract.js";
import { describe, expect, it, vi } from "vitest";
import {
  CreditError,
  CreditErrorCode,
  createInMemoryCreditRepository,
  heldExpiredBacking,
  lotBucketsOf,
  lotSums,
  supportsLots,
  type InMemoryCreditRepository,
  type LotDriftReport,
  type LotSpec,
  type PortableReservation,
} from "../../src";
import type { MemoryStore } from "../../src/repository/memory/store.js";

const USER = "u-lots";
const OP = "story_generation";
const soon = () => new Date(Date.now() + 60_000);
const PAID = (valueMicros: number, feeMicros: number | null = null): LotSpec => ({
  funding: "paid",
  valueMicros,
  feeMicros,
});

function storeOf(repo: InMemoryCreditRepository): MemoryStore {
  return (repo as unknown as { store: MemoryStore }).store;
}

function lotRepo(drift: LotDriftReport[] = []) {
  return createInMemoryCreditRepository({
    lotLedger: "on",
    onLotDrift: (report) => drift.push(report),
  });
}

async function hold(repo: InMemoryCreditRepository, amount: number, userId = USER) {
  const reserved = await repo.reserveCreditsV2({
    userId,
    amount,
    operationType: OP,
    expiresAt: soon(),
  });
  if (reserved.outcome !== "created") throw new Error(`expected a hold, got ${reserved.outcome}`);
  return reserved.reservation.id;
}

async function commit(repo: InMemoryCreditRepository, reservationId: string, userId = USER) {
  const outcome = await repo.commitReservationV2(userId, reservationId);
  if (outcome.outcome !== "committed") throw new Error(`expected a commit, got ${outcome.outcome}`);
  return (await repo.getReservation(userId, reservationId)) as PortableReservation;
}

/** The ledger equals the account, bucket by bucket. */
async function expectLotsMatch(repo: InMemoryCreditRepository, userId = USER) {
  const credits = (await repo.getUserCredits(userId))!;
  const ledger = await repo.getLotLedger(userId);
  expect(ledger?.state).not.toBeNull();
  expect(lotSums(ledger!.state!)).toEqual(
    lotBucketsOf(
      credits.balance,
      heldExpiredBacking(credits.balance, credits.expiredHoldBacking),
      credits.bonusCredits
    )
  );
}

/**
 * Every lot's value left exactly once: what draws, events and the open remainder carry
 * adds up to the value it was granted with.
 */
function expectValueConserved(repo: InMemoryCreditRepository, userId = USER) {
  const store = storeOf(repo);
  const headers = [...(store.lotHeaders.get(userId)?.values() ?? [])];
  checkLotValue(
    store.lotStates.get(userId)!,
    headers,
    [...(store.reservations.get(userId)?.values() ?? [])].flatMap((hold) => hold.lotDraws ?? []),
    [...(store.lotEvents.get(userId)?.values() ?? [])]
  );
}

lotContract({
  create: lotRepo,
  purchase: (repo, input) => repo.addCreditsV2(input),
  events: (repo, userId) => [...storeOf(repo).lotEvents.get(userId)!.values()],
  checkValue: expectValueConserved,
});

describe("lotLedger off (the default)", () => {
  it("records nothing and refuses reversals", async () => {
    const repo = createInMemoryCreditRepository();
    await repo.initializeUserCredits(USER, "free", 10, { signupBonus: 5 });
    await repo.addCreditsV2({ userId: USER, amount: 4, description: "x", options: { lot: PAID(1) } });

    expect(repo.lotLedger).toBe("off");
    expect(supportsLots(repo)).toBe(false);
    expect(await repo.getLotLedger(USER)).toEqual({ state: null });
    await expect(
      repo.reverseLot({ userId: USER, lotId: "x", kind: "refund", reversalKey: "r", refundMicros: 0 })
    ).rejects.toMatchObject({ code: CreditErrorCode.UNSUPPORTED_OPERATION });
  });

  it("still refuses an invalid lot spec", async () => {
    const repo = createInMemoryCreditRepository();
    await expect(
      repo.addCreditsV2({
        userId: USER,
        amount: 4,
        description: "x",
        options: { lot: { funding: "paid" } as LotSpec },
      })
    ).rejects.toMatchObject({ code: CreditErrorCode.INVALID_AMOUNT });
  });
});

describe("lotLedger on", () => {
  it("is reported by supportsLots", () => {
    const repo = lotRepo();
    expect(repo.lotLedger).toBe("on");
    expect(supportsLots(repo)).toBe(true);
  });

  it("deduct records adjustments, not revenue", async () => {
    const repo = lotRepo();
    await repo.initializeUserCredits(USER, "free", 2, { signupBonus: 3 });
    await repo.deductCreditsAtomic(USER, 4, { referenceId: "adj-1" });
    const events = [...storeOf(repo).lotEvents.get(USER)!.values()];
    expect(events.map((event) => [event.kind, event.bucket, event.credits, event.ref])).toEqual([
      ["adjustment", "balance", 2, "adj-1"],
      ["adjustment", "bonus", 2, "adj-1"],
    ]);
    await expectLotsMatch(repo);
  });

  it("the monthly reset expires an excess and tops a shortfall up with a free lot", async () => {
    const past = new Date(Date.now() - 86_400_000).toISOString();
    const drift: LotDriftReport[] = [];
    const repo = lotRepo(drift);
    await repo.initializeUserCredits(USER, "free", 3);
    // Back-date the reset through the raw writer: a write the ledger only follows.
    await repo.updateUserCredits(USER, { monthlyResetAt: past });
    await repo.atomicMonthlyReset(USER, "free", past);

    const { state } = (await repo.getLotLedger(USER))!;
    const headers = await Promise.all(state!.open.map((lot) => repo.getLotHeader(USER, lot.id)));
    expect(headers.map((header) => [header!.sourceType, header!.granted])).toEqual(
      expect.arrayContaining([
        ["signup", 3],
        ["monthly_reset", 22],
      ])
    );
    expect(drift).toEqual([]);
    await expectLotsMatch(repo);
  });

  it("a reset on a paid tier is flagged", async () => {
    const past = new Date(Date.now() - 86_400_000).toISOString();
    const drift: LotDriftReport[] = [];
    const repo = lotRepo(drift);
    await repo.initializeUserCredits(USER, "premium", 3);
    await repo.updateUserCredits(USER, { monthlyResetAt: past });
    await repo.atomicMonthlyReset(USER, "premium", past);
    expect(drift).toEqual([
      expect.objectContaining({ operation: "atomicMonthlyReset", anomalies: ["paid_tier_reset"] }),
    ]);
    await expectLotsMatch(repo);
  });

  it("a subscription downgrade expires the balance above the cap", async () => {
    const repo = lotRepo();
    await repo.initializeUserCredits(USER, "premium", 200);
    await repo.updateUserTier(USER, {
      tier: "premium",
      monthlyLimit: 200,
      subscriptionExpiresAt: new Date(Date.now() - 10 * 86_400_000),
    });
    const result = await repo.checkAndHandleSubscriptionExpiry(USER);
    expect(result.wasDowngraded).toBe(true);
    const events = [...storeOf(repo).lotEvents.get(USER)!.values()];
    expect(events.map((event) => [event.reason, event.credits])).toEqual([
      ["subscription_downgrade", 175],
    ]);
    await expectLotsMatch(repo);
  });

  it("a raw balance write is followed and reported as drift", async () => {
    const drift: LotDriftReport[] = [];
    const repo = lotRepo(drift);
    await repo.initializeUserCredits(USER, "free", 3);
    await repo.updateUserCredits(USER, { bonusCreditsIncrement: 4 });
    expect(drift).toEqual([
      {
        userId: USER,
        operation: "updateUserCredits",
        drift: [{ bucket: "bonus", portion: "spendable", credits: 4, phase: "after" }],
        anomalies: [],
      },
    ]);
    await expectLotsMatch(repo);
  });

  it("a drift hook that throws does not fail the write", async () => {
    const repo = createInMemoryCreditRepository({
      lotLedger: "on",
      onLotDrift: () => {
        throw new Error("metrics down");
      },
    });
    await repo.initializeUserCredits(USER, "free", 3);
    await expect(repo.updateUserCredits(USER, { balance: 9 })).resolves.toBeUndefined();
    expect((await repo.getUserCredits(USER))!.balance).toBe(9);
  });

  it("an account without a ledger gets unknown legacy lots on its next write", async () => {
    const drift: LotDriftReport[] = [];
    const repo = lotRepo(drift);
    await repo.initializeUserCredits(USER, "free", 7, { signupBonus: 2 });
    // As if the account predates the ledger.
    storeOf(repo).lotStates.delete(USER);
    storeOf(repo).lotHeaders.delete(USER);
    expect(await repo.getLotLedger(USER)).toEqual({ state: null });

    const reservation = await commit(repo, await hold(repo, 8));

    expect(drift).toEqual([]);
    expect(reservation.lotTotals).toMatchObject({ unknownCredits: 8, revenueMicros: 0 });
    const headers = [...storeOf(repo).lotHeaders.get(USER)!.values()];
    expect(headers.map((header) => [header.sourceType, header.funding, header.bucket]))
      .toEqual(expect.arrayContaining([
        ["legacy", "unknown", "balance"],
        ["legacy", "unknown", "bonus"],
      ]));
    await expectLotsMatch(repo);
  });

  it("refuses a write that would open too many lots, and leaves the account untouched", async () => {
    const repo = lotRepo();
    await repo.initializeUserCredits(USER, "free", 0);
    for (let i = 0; i < 100; i++) {
      await repo.addCreditsV2({ userId: USER, amount: 1, description: `gift ${i}` });
    }
    const before = await repo.getUserCredits(USER);
    await expect(
      repo.addCreditsV2({ userId: USER, amount: 1, description: "one too many" })
    ).rejects.toMatchObject({ code: CreditErrorCode.LOT_LIMIT_EXCEEDED });
    expect(await repo.getUserCredits(USER)).toEqual(before);
    await expectLotsMatch(repo);
  });
});

describe("random operation sequences", () => {
  function rng(seed: number) {
    let state = seed;
    return () => {
      state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
      return state / 2_147_483_648;
    };
  }

  async function runSequence(seed: number, concurrent: boolean) {
    const random = rng(seed);
    const drift: LotDriftReport[] = [];
    const repo = lotRepo(drift);
    if (concurrent) {
      repo.setSchedulingHook(() => new Promise((resolve) => setTimeout(resolve, random() * 3)));
    }
    await repo.initializeUserCredits(USER, "premium", 20, { signupBonus: 5 });
    const open: string[] = [];
    const amount = () => Math.max(0.01, Math.round(random() * 800) / 100);
    let payment = 0;

    const step = async () => {
      const pick = random();
      try {
        if (pick < 0.25) {
          payment++;
          const credits = amount();
          await repo.addCreditsV2({
            userId: USER,
            amount: credits,
            description: "pack",
            paymentRef: `pay-${seed}-${payment}`,
            options:
              random() < 0.7
                ? { lot: PAID(Math.round(credits * 1_000_000), random() < 0.5 ? null : 1_000) }
                : { lot: { funding: "free" } },
          });
        } else if (pick < 0.5) {
          const reserved = await repo.reserveCreditsV2({
            userId: USER,
            amount: amount(),
            operationType: OP,
            expiresAt: soon(),
          });
          if (reserved.outcome === "created") open.push(reserved.reservation.id);
        } else if (pick < 0.7) {
          const id = open.splice(Math.floor(random() * open.length), 1)[0];
          if (id) await repo.commitReservationV2(USER, id);
        } else if (pick < 0.78) {
          const id = open.splice(Math.floor(random() * open.length), 1)[0];
          if (id) await repo.releaseReservationV2(USER, id);
        } else if (pick < 0.86) {
          await repo.updateUserTier(USER, {
            tier: "premium",
            monthlyLimit: 200,
            balance: Math.round(random() * 3000) / 100,
          });
        } else if (pick < 0.92) {
          await repo.deductCreditsAtomic(USER, amount());
        } else {
          const ledger = (await repo.getLotLedger(USER))!.state!;
          const lot = ledger.open[Math.floor(random() * ledger.open.length)];
          if (lot) {
            await repo.reverseLot({
              userId: USER,
              lotId: lot.id,
              kind: random() < 0.5 ? "refund" : "chargeback",
              reversalKey: `rev-${seed}-${Math.floor(random() * 1e9)}`,
              refundMicros: Math.floor(random() * 5_000_000),
            });
          }
        }
      } catch (error) {
        // Shortfalls are part of the game; anything else is a failure.
        if (!/Insufficient/i.test(String(error))) throw error;
      }
    };

    if (concurrent) {
      for (let round = 0; round < 10; round++) {
        await Promise.all(Array.from({ length: 6 }, step));
        await expectLotsMatch(repo);
      }
    } else {
      for (let i = 0; i < 60; i++) {
        await step();
        await expectLotsMatch(repo);
      }
    }
    for (const id of open) await repo.releaseReservationV2(USER, id);
    await expectLotsMatch(repo);
    expectValueConserved(repo);
    expect(drift).toEqual([]);
  }

  it.each([1, 2, 3, 4, 5, 6, 7, 8])("sequential seed %i keeps lots equal to the account", async (seed) => {
    await runSequence(seed, false);
  });

  it.each([11, 12, 13, 14])("interleaved seed %i keeps lots equal to the account", async (seed) => {
    await runSequence(seed, true);
  }, 30_000);
});

describe("hooks are not called for clean writes", () => {
  it("a full happy path reports nothing", async () => {
    const onLotDrift = vi.fn();
    const repo = createInMemoryCreditRepository({ lotLedger: "on", onLotDrift });
    await repo.initializeUserCredits(USER, "free", 25, { signupBonus: 10 });
    await repo.addCreditsV2({ userId: USER, amount: 5, description: "x", paymentRef: "p", options: { lot: PAID(5) } });
    await commit(repo, await hold(repo, 30));
    expect(onLotDrift).not.toHaveBeenCalled();
  });
});

describe("every writer serializes on the user's lock", () => {
  async function paidAccount() {
    const repo = lotRepo();
    await repo.initializeUserCredits(USER, "free", 0);
    await repo.addCreditsV2({
      userId: USER,
      amount: 10,
      description: "pack",
      paymentRef: "pay-lock",
      options: { lot: PAID(10_000_000) },
    });
    const lotId = (await repo.getLotLedger(USER))!.state!.open[0]!.id;
    return { repo, lotId };
  }

  it("a refund issued while a reserve is in flight cannot take the credits it holds", async () => {
    const { repo, lotId } = await paidAccount();
    const reserving = repo.reserveCreditsV2({ userId: USER, amount: 10, operationType: OP, expiresAt: soon() });
    await Promise.resolve();
    const refund = await repo.reverseLot({
      userId: USER,
      lotId,
      kind: "refund",
      reversalKey: "refund-lock",
      refundMicros: 10_000_000,
    });
    const reserved = await reserving;

    expect(reserved.outcome).toBe("created");
    expect(refund).toMatchObject({ outcome: "reversed", creditsRemoved: 0 });
    if (reserved.outcome !== "created") return;
    expect((await repo.commitReservationV2(USER, reserved.reservation.id)).outcome).toBe("committed");
    expect(await repo.getUserCredits(USER)).toMatchObject({ bonusCredits: 0, reserved: 0 });
  });

  it("a deduct issued while a reserve is in flight sees the hold", async () => {
    const { repo } = await paidAccount();
    const reserving = repo.reserveCreditsV2({ userId: USER, amount: 10, operationType: OP, expiresAt: soon() });
    await Promise.resolve();
    const deducting = repo.deductCreditsAtomic(USER, 10);
    expect((await reserving).outcome).toBe("created");
    await expect(deducting).rejects.toThrow(/Insufficient credits/);
    expect(await repo.getUserCredits(USER)).toMatchObject({ bonusCredits: 10, reserved: 10 });
  });

  it("writers interleaved by a real yield leave the lots and the holds consistent", async () => {
    const { repo, lotId } = await paidAccount();
    repo.setSchedulingHook(() => new Promise((resolve) => setTimeout(resolve, 0)));
    const results = await Promise.allSettled([
      repo.reserveCreditsV2({ userId: USER, amount: 6, operationType: OP, expiresAt: soon() }),
      repo.reverseLot({ userId: USER, lotId, kind: "refund", reversalKey: "r-yield", refundMicros: 1 }),
      repo.addCreditsV2({ userId: USER, amount: 2, description: "gift" }),
      repo.deductCreditsAtomic(USER, 1),
    ]);
    repo.setSchedulingHook(undefined);
    const credits = (await repo.getUserCredits(USER))!;
    expect(credits.reserved).toBeLessThanOrEqual(credits.balance + credits.bonusCredits);
    expect(results.filter((result) => result.status === "rejected")).toEqual([]);
    expect(lotSums((await repo.getLotLedger(USER))!.state!)).toEqual(
      lotBucketsOf(credits.balance, heldExpiredBacking(credits.balance, credits.expiredHoldBacking), credits.bonusCredits)
    );
  });
});

describe("nothing returned or passed in is shared with the store", () => {
  it("a commit's draws and totals are copied on the way in and out", async () => {
    const repo = lotRepo();
    await repo.initializeUserCredits(USER, "free", 0);
    await repo.addCreditsV2({ userId: USER, amount: 10, description: "pack", paymentRef: "p-copy", options: { lot: PAID(10_000_000) } });
    const id = await hold(repo, 4);
    const result = await repo.commitReservationV2(USER, id);
    if (result.outcome !== "committed") throw new Error(result.outcome);

    result.reservation.lotTotals!.revenueMicros = 999;
    result.reservation.lotDraws![0]!.credits = 999;
    const stored = (await repo.getReservation(USER, id))!;
    stored.lotTotals!.paidCredits = 999;

    const again = (await repo.getReservation(USER, id))!;
    expect(again.lotTotals).toMatchObject({ revenueMicros: 4_000_000, paidCredits: 4 });
    expect(again.lotDraws![0]!.credits).toBe(4);
    const [line] = await repo.getJournalEntries({ userId: USER, source: "operation_commit" });
    expect(line!.metadata).toMatchObject({ lotTotals: { revenueMicros: 4_000_000, paidCredits: 4 } });
    // The journal line and the reservation are separate copies too.
    (line!.metadata!.lotTotals as { revenueMicros: number }).revenueMicros = 1;
    expect((await repo.getReservation(USER, id))!.lotTotals!.revenueMicros).toBe(4_000_000);
  });

  it("lot views, headers, events and caller metadata are detached", async () => {
    const repo = lotRepo();
    await repo.initializeUserCredits(USER, "free", 0);
    const metadata = { order: { id: "o-1" } };
    await repo.addCreditsV2({
      userId: USER,
      amount: 10,
      description: "pack",
      paymentRef: "p-meta",
      options: { lot: PAID(10_000_000), metadata },
    });
    metadata.order.id = "changed";
    const [purchase] = await repo.getJournalEntries({ userId: USER, source: "purchase" });
    expect(purchase!.metadata).toMatchObject({ order: { id: "o-1" } });

    const view = (await repo.getLotLedger(USER))!;
    const lotId = view.state!.open[0]!.id;
    view.state!.open[0]!.spendable = 0;
    expect((await repo.getLotLedger(USER))!.state!.open[0]!.spendable).toBe(10);
    const header = (await repo.getLotHeader(USER, lotId))!;
    header.granted = 0;
    expect((await repo.getLotHeader(USER, lotId))!.granted).toBe(10);

    const input = { userId: USER, lotId, kind: "refund" as const, reversalKey: "r-copy", refundMicros: 10_000_000 };
    const reversed = await repo.reverseLot(input);
    if (reversed.outcome !== "reversed") throw new Error(reversed.outcome);
    reversed.event.reversal!.refundMicros = 1;
    reversed.event.credits = 0;
    const replay = await repo.reverseLot(input);
    expect(replay).toMatchObject({ outcome: "replayed", event: { credits: 10, reversal: { refundMicros: 10_000_000 } } });
    if (replay.outcome !== "replayed") return;
    replay.event.reversal!.refundMicros = 2;
    const [refundLine] = await repo.getJournalEntries({ userId: USER, source: "refund" });
    expect(refundLine!.metadata).toMatchObject({ reversal: { refundMicros: 10_000_000 } });
  });

  it("a new account is returned as a copy", async () => {
    const repo = lotRepo();
    const created = await repo.initializeUserCredits(USER, "free", 5);
    created.balance = 999;
    expect((await repo.getUserCredits(USER))!.balance).toBe(5);
  });
});

describe("caller data that cannot be stored is refused before anything moves", () => {
  const uncloneable = () => ({ callback: () => undefined });

  /** Everything the store holds, as plain data, to compare before and after. */
  function stateOf(repo: InMemoryCreditRepository) {
    const store = storeOf(repo);
    const nested = <V>(map: Map<string, Map<string, V>>) =>
      [...map].map(([key, inner]) => [key, [...inner]]);
    return structuredClone({
      users: [...store.users],
      reservations: nested(store.reservations),
      transactions: [...store.transactions],
      usageLogs: store.usageLogs,
      journalEntries: [...store.journalEntries],
      reservationKeys: [...store.reservationKeys],
      journalKeys: [...store.journalKeys],
      lotStates: [...store.lotStates],
      lotHeaders: nested(store.lotHeaders),
      lotEvents: nested(store.lotEvents),
    });
  }

  async function expectRefusedUntouched(repo: InMemoryCreditRepository, write: () => Promise<unknown>) {
    const before = stateOf(repo);
    await expect(write()).rejects.toThrow();
    expect(stateOf(repo)).toEqual(before);
  }

  for (const ledger of ["off", "on"] as const) {
    describe(`lotLedger ${ledger}`, () => {
      async function account() {
        const repo = createInMemoryCreditRepository({ lotLedger: ledger });
        await repo.initializeUserCredits(USER, "free", 10);
        return repo;
      }

      it("commitReservationV2, and a retry then commits", async () => {
        const repo = await account();
        const id = await hold(repo, 4);
        await expectRefusedUntouched(repo, () =>
          repo.commitReservationV2(USER, id, { metadata: uncloneable() })
        );
        expect((await repo.commitReservationV2(USER, id)).outcome).toBe("committed");
        expect((await repo.getUserCredits(USER))!.balance).toBe(6);
      });

      it("releaseReservationV2", async () => {
        const repo = await account();
        const id = await hold(repo, 4);
        await expectRefusedUntouched(repo, () =>
          repo.releaseReservationV2(USER, id, { metadata: uncloneable() })
        );
        expect((await repo.releaseReservationV2(USER, id)).outcome).toBe("released");
      });

      it("expireReservationV2", async () => {
        const repo = await account();
        const id = await hold(repo, 4);
        const asOf = new Date(Date.now() + 120_000);
        await expectRefusedUntouched(repo, () =>
          repo.expireReservationV2(USER, id, { asOf, metadata: uncloneable() })
        );
        expect((await repo.expireReservationV2(USER, id, { asOf })).outcome).toBe("expired");
      });

      it("addCreditsV2, including on an account it would have created", async () => {
        const repo = await account();
        for (const userId of [USER, "u-not-yet"]) {
          await expectRefusedUntouched(repo, () =>
            repo.addCreditsV2({
              userId,
              amount: 5,
              description: "pack",
              paymentRef: `pay-${userId}`,
              options: { metadata: uncloneable() },
            })
          );
        }
        expect(await repo.getUserCredits("u-not-yet")).toBeNull();
        expect(
          (await repo.addCreditsV2({ userId: USER, amount: 5, description: "pack", paymentRef: `pay-${USER}` }))
            .outcome
        ).toBe("created");
      });

      it("deductCreditsAtomic", async () => {
        const repo = await account();
        await expectRefusedUntouched(repo, () =>
          repo.deductCreditsAtomic(USER, 2, {
            referenceId: "adj-1",
            description: "fix",
            metadata: uncloneable(),
          })
        );
      });

      it("createJournalEntry and logUsage", async () => {
        const repo = await account();
        await expectRefusedUntouched(repo, () =>
          repo.createJournalEntry({
            userId: USER,
            entryType: "credit",
            amount: 1,
            balanceAfter: 10,
            source: "bonus",
            referenceId: "r",
            referenceType: "adjustment",
            description: "x",
            metadata: uncloneable(),
          })
        );
        await expectRefusedUntouched(repo, () =>
          repo.logUsage({
            userId: USER,
            operationType: OP,
            creditsUsed: 1,
            success: true,
            metadata: uncloneable(),
          })
        );
      });
    });
  }

  it("reverseLot", async () => {
    const repo = lotRepo();
    await repo.initializeUserCredits(USER, "free", 0);
    await repo.addCreditsV2({ userId: USER, amount: 10, description: "pack", paymentRef: "p-r", options: { lot: PAID(10_000_000) } });
    const lotId = (await repo.getLotLedger(USER))!.state!.open[0]!.id;
    await expectRefusedUntouched(repo, () =>
      repo.reverseLot({
        userId: USER,
        lotId,
        kind: "refund",
        reversalKey: "r-bad",
        refundMicros: 10_000_000,
        metadata: uncloneable(),
      })
    );
    expect((await repo.reverseLot({ userId: USER, lotId, kind: "refund", reversalKey: "r-bad", refundMicros: 1 })).outcome)
      .toBe("reversed");
  });

  it("a lot spec whose header fields are not plain values", async () => {
    const repo = lotRepo();
    await repo.initializeUserCredits(USER, "free", 0);
    for (const lot of [
      { ...PAID(1_000_000), sourceRef: (() => "x") as unknown as string },
      { ...PAID(1_000_000), sourceType: "gift" as never },
      { ...PAID(1_000_000), valuationBasis: "guess" as never },
    ]) {
      await expectRefusedUntouched(repo, () =>
        repo.addCreditsV2({ userId: USER, amount: 1, description: "pack", options: { lot } })
      );
    }
  });
});
