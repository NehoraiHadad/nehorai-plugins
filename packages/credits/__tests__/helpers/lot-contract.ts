import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { heldExpiredBacking, lotBucketsOf, lotSums } from "../../src/core/index.js";
import type {
  AddCreditsOutcome,
  AddCreditsV2Input,
  ICreditRepository,
  ICreditRepositoryLots,
  ICreditRepositoryV2,
  LotEvent,
  LotSpec,
  PortableReservation,
} from "../../src";

type Repository = ICreditRepository & ICreditRepositoryLots & ICreditRepositoryV2;

export function lotContract<R extends Repository>(target: {
  create(): R;
  purchase(repo: R, input: AddCreditsV2Input & { paymentRef: string }): Promise<AddCreditsOutcome>;
  events(repo: R, userId: string): Promise<LotEvent[]> | LotEvent[];
  checkValue(repo: R, userId: string): void | Promise<void>;
}) {
  describe("credit lot contract", () => {
    let repo: R;
    let userId: string;
    beforeEach(() => {
      repo = target.create();
      userId = randomUUID();
    });

    const OP = "story_generation";
    const soon = () => new Date(Date.now() + 60_000);
    const PAID = (valueMicros: number, feeMicros: number | null = null): LotSpec => ({
      funding: "paid",
      valueMicros,
      feeMicros,
    });

    async function hold(amount: number) {
      const reserved = await repo.reserveCreditsV2({
        userId,
        amount,
        operationType: OP,
        expiresAt: soon(),
      });
      if (reserved.outcome !== "created") throw new Error(`expected a hold, got ${reserved.outcome}`);
      return reserved.reservation.id;
    }

    async function commit(reservationId: string) {
      const outcome = await repo.commitReservationV2(userId, reservationId);
      if (outcome.outcome !== "committed") throw new Error(`expected a commit, got ${outcome.outcome}`);
      return (await repo.getReservation(userId, reservationId)) as PortableReservation;
    }

    /** The ledger equals the account, bucket by bucket. */
    async function expectLotsMatch() {
      const credits = (await repo.getUserCredits(userId))!;
      const ledger = await repo.getLotLedger(userId);
      expect(ledger?.state).not.toBeNull();
      expect(lotSums(ledger!.state!)).toEqual(
        lotBucketsOf(
          credits.balance,
          heldExpiredBacking(credits.balance, credits.expiredHoldBacking),
          credits.bonusCredits,
        ),
      );
    }

    it("opens free lots for the signup allotment and the signup gift", async () => {
      await repo.initializeUserCredits(userId, "free", 25, { signupBonus: 10 });

      const { state } = (await repo.getLotLedger(userId))!;
      expect(state!.open.map((lot) => [lot.bucket, lot.funding, lot.spendable])).toEqual(
        expect.arrayContaining([
          ["balance", "free", 25],
          ["bonus", "free", 10],
        ]),
      );
      for (const lot of state!.open) {
        expect(await repo.getLotHeader(userId, lot.id)).toMatchObject({
          sourceType: "signup",
          valuationBasis: "free",
          valueMicros: 0,
        });
      }
      await expectLotsMatch();
    });

    it("a purchase opens a paid bonus lot carrying its payment reference", async () => {
      await repo.initializeUserCredits(userId, "free", 0);
      await target.purchase(repo, {
        userId,
        amount: 50,
        description: "pack",
        paymentRef: `pay-${userId}`,
        options: { lot: PAID(9_990_000, 400_000) },
      });
      await repo.addCreditsAtomic(userId, 5, "gift");

      const { state } = (await repo.getLotLedger(userId))!;
      const headers = await Promise.all(state!.open.map((lot) => repo.getLotHeader(userId, lot.id)));
      expect(headers).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            funding: "paid",
            sourceType: "purchase",
            sourceRef: `pay-${userId}`,
            valueMicros: 9_990_000,
          }),
          expect.objectContaining({
            funding: "unknown",
            sourceType: "admin",
            sourceRef: null,
            valueMicros: null,
          }),
        ]),
      );
      await expectLotsMatch();
    });

    it("a replayed purchase opens no second lot", async () => {
      await repo.initializeUserCredits(userId, "free", 0);
      const input = {
        userId,
        amount: 50,
        description: "pack",
        paymentRef: `pay-${userId}`,
        options: { lot: PAID(9_990_000) },
      };
      await target.purchase(repo, input);
      expect((await target.purchase(repo, input)).outcome).toBe("replayed");
      expect(
        (await repo.getLotLedger(userId))!.state!.open.filter((lot) => lot.funding === "paid"),
      ).toHaveLength(1);
    });

    it("a commit spanning lots records each draw, paid first within a bucket", async () => {
      await repo.initializeUserCredits(userId, "free", 5, { signupBonus: 2 });
      await target.purchase(repo, {
        userId,
        amount: 10,
        description: "pack",
        paymentRef: `pay-${userId}`,
        options: { lot: PAID(10_000_000, 500_000) },
      });

      const reservation = await commit(await hold(8));

      // Balance before bonus; within the bonus, paid before the free signup gift.
      expect(reservation.lotDraws!.map((draw) => [draw.bucket, draw.funding, draw.credits])).toEqual([
        ["balance", "free", 5],
        ["bonus", "paid", 3],
      ]);
      expect(reservation.lotTotals).toEqual({
        revenueMicros: 3_000_000,
        feeMicros: 150_000,
        paidCredits: 3,
        freeCredits: 5,
        unknownCredits: 0,
        unknownFeeCredits: 0,
      });
      const [line] = await repo.getJournalEntries({ userId, source: "operation_commit" });
      expect(line?.metadata).toMatchObject({ lotTotals: reservation.lotTotals });
      await expectLotsMatch();
      await target.checkValue(repo, userId);
    });

    it("a hold kept across a balance replacement is paid from the credits that backed it", async () => {
      await repo.initializeUserCredits(userId, "premium", 10);
      const id = await hold(8);

      // Only the new plan's credits: the old allotment expires except what backs the open
      // hold. The floor keeps 8 (the hold) and the target is 2, so 6 old credits are marked
      // as backing and the other 4 expire.
      await repo.updateUserTier(userId, { tier: "pro", monthlyLimit: 500, balance: 2 });
      await expectLotsMatch();
      const expired = (await target.events(repo, userId)).filter((event) => event.kind === "expire");
      expect(expired.map((event) => [event.reason, event.credits])).toEqual([["tier_balance", 4]]);

      const reservation = await commit(id);
      expect(reservation.lotDraws!.map((draw) => [draw.portion, draw.credits])).toEqual([
        ["backing", 6],
        ["spendable", 2],
      ]);
      expect(new Set(reservation.lotDraws!.map((draw) => draw.lotId)).size).toBe(2);
      await expectLotsMatch();
    });

    it("a mixed hold across a replacement draws backing, then the new allotment", async () => {
      await repo.initializeUserCredits(userId, "premium", 6);
      await target.purchase(repo, {
        userId,
        amount: 4,
        description: "pack",
        paymentRef: `pay-${userId}`,
        options: { lot: PAID(4_000_000) },
      });
      const id = await hold(9);
      // The hold needs 9 and the bonus covers 4, so 5 of the balance stay: 3 new and 2 old
      // marked as backing. The other 4 old credits expire.
      await repo.updateUserTier(userId, { tier: "pro", monthlyLimit: 500, balance: 3 });
      await expectLotsMatch();

      const reservation = await commit(id);
      expect(
        reservation.lotDraws!.map((draw) => [draw.bucket, draw.portion, draw.funding, draw.credits]),
      ).toEqual([
        ["balance", "backing", "free", 2],
        ["balance", "spendable", "free", 3],
        ["bonus", "spendable", "paid", 4],
      ]);
      expect(reservation.lotTotals).toMatchObject({
        paidCredits: 4,
        freeCredits: 5,
        revenueMicros: 4_000_000,
      });
      await expectLotsMatch();
      await target.checkValue(repo, userId);
    });

    it("a release after a replacement expires the backing it no longer needs", async () => {
      await repo.initializeUserCredits(userId, "premium", 10);
      const id = await hold(8);
      await repo.updateUserTier(userId, { tier: "pro", monthlyLimit: 500, balance: 2 });

      await repo.releaseReservationV2(userId, id);

      const events = await target.events(repo, userId);
      expect(events.filter((event) => event.reason === "release").map((event) => event.credits)).toEqual([6]);
      expect((await repo.getUserCredits(userId))!.balance).toBe(2);
      await expectLotsMatch();
    });

    it("an expired hold's backing leaves as breakage", async () => {
      await repo.initializeUserCredits(userId, "premium", 10);
      const id = await hold(8);
      await repo.updateUserTier(userId, { tier: "pro", monthlyLimit: 500, balance: 2 });

      await repo.expireReservationV2(userId, id, { asOf: new Date(Date.now() + 120_000) });

      const events = await target.events(repo, userId);
      expect(events.filter((event) => event.reason === "expire").map((event) => event.kind)).toEqual([
        "expire",
      ]);
      await expectLotsMatch();
    });

    describe("reverseLot", () => {
      async function purchased() {
        await repo.initializeUserCredits(userId, "free", 0);
        await target.purchase(repo, {
          userId,
          amount: 10,
          description: "pack",
          paymentRef: `pay-${userId}`,
          options: { lot: PAID(10_000_000, 500_000) },
        });
        await commit(await hold(4));
        const lot = (await repo.getLotLedger(userId))!.state!.open.find((open) => open.funding === "paid")!;
        return { lotId: lot.id };
      }

      it("a refund takes back what the lot holds and journals it", async () => {
        const { lotId } = await purchased();
        const outcome = await repo.reverseLot({
          userId,
          lotId,
          kind: "refund",
          reversalKey: "refund-1",
          refundMicros: 10_000_000,
        });
        expect(outcome).toMatchObject({
          outcome: "reversed",
          creditsRemoved: 6,
          event: {
            kind: "refund",
            credits: 6,
            valueMicros: 6_000_000,
            reversal: { contraRevenueMicros: 4_000_000, uncollectedCredits: 4 },
          },
        });
        expect((await repo.getUserCredits(userId))!.bonusCredits).toBe(0);
        const [line] = await repo.getJournalEntries({ userId, source: "refund" });
        expect(line).toMatchObject({ entryType: "debit", amount: 6, referenceId: "refund-1" });
        expect(await repo.getLotHeader(userId, lotId)).toMatchObject({
          drawnValueMicros: 10_000_000,
          drawnFeeMicros: 500_000,
        });
        await expectLotsMatch();
        await target.checkValue(repo, userId);
      });

      it("a repeat is replayed and a reused key is a conflict; neither writes", async () => {
        const { lotId } = await purchased();
        const input = {
          userId,
          lotId,
          kind: "refund" as const,
          reversalKey: "refund-1",
          refundMicros: 1_000_000,
          credits: 1,
        };
        await repo.reverseLot(input);
        const before = await repo.getUserCredits(userId);

        expect((await repo.reverseLot(input)).outcome).toBe("replayed");
        expect(await repo.reverseLot({ ...input, kind: "chargeback" })).toMatchObject({
          outcome: "conflict",
          mismatch: "kind",
        });
        expect(await repo.reverseLot({ ...input, lotId: "other" })).toMatchObject({
          outcome: "conflict",
          mismatch: "lotId",
        });
        expect(await repo.getUserCredits(userId)).toEqual(before);
      });

      it("an unknown lot is not_found", async () => {
        await purchased();
        expect(
          await repo.reverseLot({
            userId,
            lotId: "nope",
            kind: "refund",
            reversalKey: "k",
            refundMicros: 0,
          }),
        ).toEqual({ outcome: "not_found", lotId: "nope" });
      });

      it("a chargeback never uncovers an open hold", async () => {
        const { lotId } = await purchased();
        await hold(5);
        const outcome = await repo.reverseLot({
          userId,
          lotId,
          kind: "chargeback",
          reversalKey: "cb-1",
          refundMicros: 10_000_000,
          chargebackFeeMicros: 15_000_000,
        });
        expect(outcome).toMatchObject({
          outcome: "reversed",
          creditsRemoved: 1,
          event: { reversal: { keptCredits: 5, chargebackFeeMicros: 15_000_000 } },
        });
        const credits = (await repo.getUserCredits(userId))!;
        expect(credits.bonusCredits).toBe(credits.reserved);
        await expectLotsMatch();
      });

      it("a closed lot reverses for 0 credits, still journaled", async () => {
        await repo.initializeUserCredits(userId, "free", 0);
        await target.purchase(repo, {
          userId,
          amount: 2,
          description: "pack",
          paymentRef: `pay-${userId}`,
          options: { lot: PAID(2_000_000) },
        });
        const lotId = (await repo.getLotLedger(userId))!.state!.open[0]!.id;
        await commit(await hold(2));
        expect((await repo.getLotHeader(userId, lotId))!.closedAt).toBeDefined();

        const outcome = await repo.reverseLot({
          userId,
          lotId,
          kind: "refund",
          reversalKey: "late",
          refundMicros: 2_000_000,
        });
        expect(outcome).toMatchObject({
          outcome: "reversed",
          creditsRemoved: 0,
          event: { reversal: { contraRevenueMicros: 2_000_000, uncollectedCredits: 2 } },
        });
        expect(await repo.getJournalEntries({ userId, source: "refund" })).toHaveLength(1);
      });

      it("refuses a malformed amount before writing", async () => {
        const { lotId } = await purchased();
        const before = await repo.getUserCredits(userId);
        await expect(
          repo.reverseLot({ userId, lotId, kind: "refund", reversalKey: "k", refundMicros: 0.5 }),
        ).rejects.toMatchObject({ code: "INVALID_AMOUNT" });
        expect(await repo.getUserCredits(userId)).toEqual(before);
      });
    });
  });
}
