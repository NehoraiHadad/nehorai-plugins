/**
 * The in-memory adapter lists records most recent first, also when several share a millisecond
 * (a fast machine writes many in one: CI failed on it at random).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createInMemoryCreditRepository } from "../../src/index.js";

const USER = "user-1";

describe("the in-memory adapter's order within one millisecond", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-15T10:00:00.000Z"));
  });
  afterEach(() => vi.useRealTimers());

  it("lists journal entries and transactions newest first, across pages", async () => {
    const repo = createInMemoryCreditRepository();
    await repo.initializeUserCredits(USER, "premium", 100);
    for (const n of [1, 2, 3]) await repo.addCreditsAtomic(USER, n, `top up ${n}`);

    const entries = await repo.getJournalEntries({ userId: USER });
    expect(new Set(entries.map((e) => String(e.createdAt))).size).toBe(1);
    expect(entries.slice(0, 3).map((e) => e.amount)).toEqual([3, 2, 1]);
    expect((await repo.getJournalEntries({ userId: USER, limit: 1, offset: 1 }))[0]?.amount).toBe(2);
    expect((await repo.getTransactions(USER)).slice(0, 3).map((t) => t.amount)).toEqual([3, 2, 1]);
  });

  it("lists usage logs newest first, and time still decides over storing order", async () => {
    const repo = createInMemoryCreditRepository();
    const log = (resourceId: string) => repo.logUsage({ userId: USER, operationType: "story_generation", creditsUsed: 1, success: true, resourceId });
    await log("a");
    await log("b");
    vi.setSystemTime(new Date("2026-12-15T09:00:00.000Z"));
    await log("earlier");
    expect((await repo.getUsageLogs({ userId: USER })).map((l) => l.resourceId)).toEqual(["b", "a", "earlier"]);
  });
});
