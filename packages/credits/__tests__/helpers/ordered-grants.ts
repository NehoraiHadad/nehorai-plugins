import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import type { ICreditRepository, SubscriptionGrantRepository } from "../../src";

interface Fixture<Guard> {
  repo: ICreditRepository & SubscriptionGrantRepository<Guard>;
  guard: Guard;
  erase(): Promise<void>;
  grantedBeforeErasure(): Promise<boolean>;
}

export function orderedGrantTests<Guard>(create: (id: string) => Fixture<Guard>) {
  async function setup() {
    const userId = randomUUID();
    const { repo, guard, erase, grantedBeforeErasure } = create(userId);
    await repo.initializeUserCredits(userId, "free", 5);
    await repo.updateUserCredits(userId, { bonusCredits: 7, monthlyUsed: 4 });
    const grant = (sequence: number, period: number, grantKey = `paid/${sequence}/${period}`) => {
      const task = { sequence, period, key: grantKey };
      return repo.grantSubscriptionCycle({
        userId,
        grantKey,
        order: task,
        unlessExists: guard,
        tier: `plan-${sequence}`,
        credits: sequence * 100 + period,
        monthlyResetAt: "2030-02-01T00:00:00.000Z",
        subscriptionExpiresAt: "2030-02-02T00:00:00.000Z",
        description: "Subscription period",
      });
    };
    const snapshot = async () => ({
      account: await repo.getUserCredits(userId),
      journal: await repo.getJournalEntries({ userId, source: "subscription_grant" }),
    });
    return { grant, snapshot, erase, grantedBeforeErasure };
  }

  it("compares sequence first and replays before erasure or order", async () => {
    const { grant, snapshot, erase } = await setup();
    expect(await grant(1, 5)).toBe("granted");
    expect(await grant(2, 0)).toBe("granted");
    const before = await snapshot();
    expect(before.account).toMatchObject({
      tier: "plan-2", balance: 200, bonusCredits: 7, monthlyLimit: 200, monthlyUsed: 0,
    });
    expect(before.account?.lastGrantOrder).toEqual({ sequence: 2, period: 0 });
    expect(before.journal).toHaveLength(2);
    expect(await grant(1, 6)).toBe("superseded");
    expect(await grant(2, 0, "another")).toBe("superseded");
    await erase();
    expect(await grant(1, 5)).toBe("granted");
    expect(await grant(1, 6)).toBe("blocked");
    expect(await grant(2, 1)).toBe("blocked");
    expect(await snapshot()).toEqual(before);
  });

  it("does not let a bad order poison later comparisons", async () => {
    const { grant, snapshot } = await setup();
    const before = await snapshot();
    await expect(grant(1, 0.5)).rejects.toThrow(/sequence and period/);
    expect(await snapshot()).toEqual(before);
    expect(await grant(1, 0)).toBe("granted");
  });

  it("journals two concurrent deliveries exactly once", async () => {
    const { grant, snapshot } = await setup();
    expect(await Promise.all([grant(1, 2), grant(1, 2)])).toEqual(["granted", "granted"]);
    expect((await snapshot()).journal).toMatchObject([{ amount: 102, balanceAfter: 109 }]);
  });

  it("ends at period 3 whichever grant locks first", async () => {
    const { grant, snapshot } = await setup();
    const [later, earlier] = await Promise.all([grant(1, 3), grant(1, 2)]);
    expect(later).toBe("granted");
    expect(["granted", "superseded"]).toContain(earlier);
    const { account, journal } = await snapshot();
    expect(account).toMatchObject({ balance: 103, lastGrantOrder: { sequence: 1, period: 3 } });
    expect(journal).toHaveLength(earlier === "granted" ? 2 : 1);
    expect(await grant(1, 2)).toBe(earlier);
  });

  it("either commits before erasure or leaves everything untouched", async () => {
    const { grant, snapshot, erase, grantedBeforeErasure } = await setup();
    const before = await snapshot();
    const [result] = await Promise.all([grant(1, 0), erase()]);
    if (result === "granted") {
      expect(await grantedBeforeErasure()).toBe(true);
      expect((await snapshot()).journal).toHaveLength(1);
    } else {
      expect(result).toBe("blocked");
      expect(await snapshot()).toEqual(before);
    }
    expect(await grant(1, 1)).toBe("blocked");
  });
}
