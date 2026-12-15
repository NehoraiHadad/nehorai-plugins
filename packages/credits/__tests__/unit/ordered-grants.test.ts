import { describe } from "vitest";
import { createInMemoryCreditRepository } from "../../src";
import { orderedGrantTests } from "../helpers/ordered-grants.js";

describe("ordered grants (memory)", () => {
  orderedGrantTests((userId) => {
    const repo = createInMemoryCreditRepository();
    let erased = false;
    let landed = false;
    return {
      repo,
      guard: () => erased,
      async erase() {
        erased = true;
        landed = (await repo.getJournalEntries({ userId, source: "subscription_grant" })).length > 0;
      },
      grantedBeforeErasure: async () => landed,
    };
  });
});
