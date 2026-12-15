import { randomUUID } from "node:crypto";
import { deleteApp, initializeApp, type App } from "firebase-admin/app";
import { getFirestore, type Firestore } from "firebase-admin/firestore";
import { afterAll, beforeAll, describe } from "vitest";
import { BALANCE_DOC_ID, FirestoreCreditRepository, getUserCreditsCollection } from "../src";
import { orderedGrantTests } from "../../credits/__tests__/helpers/ordered-grants.js";
import { retryEmulatorClosedTransactions } from "./emulator-transactions.js";

describe.skipIf(!process.env.FIRESTORE_EMULATOR_HOST)("ordered grants (emulator)", { timeout: 60_000 }, () => {
  let app: App;
  let db: Firestore;
  beforeAll(() => {
    app = initializeApp({ projectId: "credits-firestore-test" }, randomUUID());
    db = retryEmulatorClosedTransactions(getFirestore(app));
  });
  afterAll(async () => { await deleteApp(app); });

  orderedGrantTests((userId) => {
    const guard = db.collection("erased_subjects").doc(userId);
    return {
      repo: new FirestoreCreditRepository(db),
      guard,
      async erase() { await guard.create({ erased: true }); },
      async grantedBeforeErasure() {
        const account = await getUserCreditsCollection(db, userId).doc(BALANCE_DOC_ID).get();
        return account.updateTime!.valueOf() <= (await guard.get()).createTime!.valueOf();
      },
    };
  });
});
