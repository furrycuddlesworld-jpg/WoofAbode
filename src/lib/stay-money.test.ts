import { describe, expect, it } from "vitest";
import type { BillLine } from "./billing";
import { stayMoney } from "./stay-money";
import type { Bill, StayRow } from "./types";

const stay = (over: Partial<StayRow> = {}): StayRow => ({
  id: "s1",
  dog_id: "d1",
  planned_start: "2026-10-30",
  planned_end: "2026-11-02",
  actual_start: null,
  actual_end: null,
  status: "completed",
  night_rate_override: null,
  override_reason: null,
  notes: null,
  imported: false,
  imported_amount: null,
  imported_paid: null,
  created_at: "",
  ...over,
});
const rates = [
  {
    dog_id: "d1",
    effective_from: "2026-01-01",
    day_rate: 600,
    night_rate: 1000,
    same_day_rate: 750,
  },
];
const line = (amount: number, stayId = "s1"): BillLine => ({
  dog_id: "d1",
  dog_name: "Miso",
  kind: "night",
  description: "",
  quantity: 1,
  rate: amount,
  amount,
  estimate: false,
  stay_id: stayId,
});
const bill = (id: string, month: string, status: Bill["status"], lines: BillLine[]) => ({
  id,
  month,
  status,
  lines,
});

describe("stayMoney", () => {
  it("prices nights from the rate card and says when nothing is billed", () => {
    expect(stayMoney(stay(), rates, [])).toEqual({
      amount: 3000,
      estimate: false,
      billed: null,
      payment: "not_billed",
    });
  });

  it("uses the special rate and marks upcoming stays as estimates", () => {
    const m = stayMoney(stay({ status: "scheduled", night_rate_override: 800 }), rates, []);
    expect(m).toMatchObject({ amount: 2400, estimate: true });
  });

  it("is paid only when every month the stay touches has a paid bill", () => {
    const oct = bill("b1", "2026-10", "paid", [line(2000)]);
    const nov = bill("b2", "2026-11", "paid", [line(1000)]);
    expect(stayMoney(stay(), rates, [oct]).payment).toBe("partly_paid");
    expect(stayMoney(stay(), rates, [oct, nov]).payment).toBe("paid");
  });

  it("reports unpaid, partly paid and payments awaiting confirmation", () => {
    const oct = bill("b1", "2026-10", "pending", [line(2000)]);
    const nov = bill("b2", "2026-11", "partly_paid", [line(1000)]);
    expect(stayMoney(stay(), rates, [{ ...oct }, { ...nov, status: "pending" }]).payment).toBe(
      "unpaid",
    );
    expect(stayMoney(stay(), rates, [oct, nov]).payment).toBe("partly_paid");
    expect(stayMoney(stay(), rates, [oct, nov], new Set(["b1"])).payment).toBe("to_confirm");
  });

  it("ignores other stays' lines and flags a bill that no longer matches", () => {
    const oct = bill("b1", "2026-10", "pending", [line(1500), line(999, "other")]);
    const nov = bill("b2", "2026-11", "pending", [line(1000)]);
    expect(stayMoney(stay(), rates, [oct, nov]).billed).toBe(2500);
  });

  it("uses the saved amount and paid flag for imported history", () => {
    expect(
      stayMoney(stay({ imported: true, imported_amount: 4200, imported_paid: true }), rates, []),
    ).toEqual({
      amount: 4200,
      estimate: false,
      billed: null,
      payment: "paid",
    });
  });

  it("shows no charge for cancelled stays", () => {
    expect(stayMoney(stay({ status: "cancelled" }), rates, []).payment).toBe("cancelled");
  });
});
