import { expect } from "vitest";
import type { LotDraw, LotEvent, LotHeader, LotLedgerState } from "../../src";

export function checkLotValue(
  state: LotLedgerState,
  headers: LotHeader[],
  draws: LotDraw[],
  events: LotEvent[]
) {
  const left = new Map<string, number>();
  for (const draw of draws) {
    left.set(draw.lotId, (left.get(draw.lotId) ?? 0) + (draw.valueMicros ?? 0));
  }
  for (const event of events) {
    if (event.kind === "reconcile" && event.reason === "unknown_lot") continue;
    left.set(event.lotId, (left.get(event.lotId) ?? 0) + (event.valueMicros ?? 0));
  }
  const open = new Map(state.open.map((lot) => [lot.id, lot]));
  for (const header of headers) {
    if (header.valueMicros === null) continue;
    const lot = open.get(header.id);
    const drawn = left.get(header.id) ?? 0;
    if (lot) {
      expect(drawn).toBe(lot.drawnValueMicros);
    } else {
      expect(header.closedAt).toBeDefined();
      expect(drawn).toBe(header.valueMicros);
      expect(header.drawnValueMicros).toBe(header.valueMicros);
    }
  }
}
