import { describe, expect, it } from "vitest";

import {
  applyDayEdits,
  applyStayEdit,
  dayEditsFrom,
  moveToDate,
  stayEditError,
  stayEditFrom,
  stayPatch,
  staysInMonth,
} from "./bill-edit";
import { calculateBill } from "./billing";
import { toISTDate } from "./dates";
import type { DayBoarding, StayRow } from "./types";

const stay = (over: Partial<StayRow> = {}): StayRow => ({
  id: "s1",
  dog_id: "d1",
  planned_start: "2026-12-20",
  planned_end: "2026-12-23",
  actual_start: null,
  actual_end: null,
  status: "scheduled",
  night_rate_override: null,
  override_reason: null,
  notes: null,
  imported: false,
  imported_amount: null,
  imported_paid: null,
  created_at: "2026-12-01T00:00:00Z",
  ...over,
});

const day = (date: string, over: Partial<DayBoarding> = {}): DayBoarding => ({
  id: date,
  dog_id: "d1",
  date,
  status: "present",
  imported: false,
  marked_at: null,
  rate_override: null,
  override_reason: null,
  ...over,
});

const rates = [
  {
    dog_id: "d1",
    effective_from: "2026-01-01",
    day_rate: 600,
    night_rate: 2000,
    same_day_rate: 750,
  },
];

describe("stay edits", () => {
  it("changes tentative dates when the stay has no actual dates", () => {
    const s = stay();
    expect(stayPatch(s, { ...stayEditFrom(s), start: "2026-12-21" })).toEqual({
      planned_start: "2026-12-21",
    });
    expect(stayPatch(s, stayEditFrom(s))).toBeNull();
  });

  it("moves actual dates and keeps the India time of day", () => {
    const s = stay({
      status: "completed",
      actual_start: "2026-12-20T05:30:00Z",
      actual_end: "2026-12-23T06:00:00Z",
    });
    const patch = stayPatch(s, { ...stayEditFrom(s), start: "2026-12-21", end: "2026-12-22" })!;
    expect(patch.actual_start).toBe("2026-12-21T05:30:00.000Z");
    expect(toISTDate(patch.actual_end!)).toBe("2026-12-22");
    // 01:30 on 21 Dec in India moves to 01:30 on 25 Dec in India.
    expect(moveToDate("2026-12-20T20:00:00Z", "2026-12-25")).toBe("2026-12-24T20:00:00.000Z");
  });

  it("sets and clears a special rate", () => {
    const s = stay();
    expect(stayPatch(s, { ...stayEditFrom(s), rate: "1500" })).toEqual({
      night_rate_override: 1500,
      override_reason: "Changed on the bill",
    });
    const special = stay({ night_rate_override: 1500, override_reason: "x" });
    expect(stayEditFrom(special).rate).toBe("1500");
    expect(stayPatch(special, { ...stayEditFrom(special), rate: "" })).toEqual({
      night_rate_override: null,
      override_reason: null,
    });
  });

  it("removing a stay cancels it and takes it off the bill", () => {
    const dup = stay({ id: "s2", planned_start: "2026-12-22", night_rate_override: 750 });
    const edited = applyStayEdit(dup, { ...stayEditFrom(dup), remove: true });
    expect(edited.status).toBe("cancelled");
    const bill = calculateBill({
      month: "2026-12",
      dogs: [{ id: "d1", name: "Mustang" }],
      rates,
      dayRecords: [],
      stays: [stay(), edited],
    });
    expect(bill.total).toBe(6000);
  });

  it("imported stays keep the spreadsheet amount per night", () => {
    const s = stay({ imported: true, imported_amount: 3000 });
    expect(stayEditFrom(s).rate).toBe("1000");
    expect(stayPatch(s, { ...stayEditFrom(s), end: "2026-12-22" })).toEqual({
      planned_end: "2026-12-22",
      imported_amount: 2000,
    });
  });

  it("flags bad dates", () => {
    expect(
      stayEditError({
        id: "s",
        start: "2026-12-05",
        end: "2026-12-04",
        rate: "",
        remove: false,
        extras: [],
      }),
    ).toMatch(/before/);
  });

  it("finds stays with nights in the month", () => {
    const stays = [
      stay({ id: "a" }),
      stay({ id: "b", planned_start: "2026-11-28", planned_end: "2026-12-01" }),
      stay({ id: "c", planned_start: "2026-11-28", planned_end: "2026-11-30" }),
      stay({ id: "d", status: "cancelled" }),
    ];
    expect(staysInMonth(stays, "2026-12").map((s) => s.id)).toEqual(["a"]);
    expect(staysInMonth(stays, "2026-11").map((s) => s.id)).toEqual(["b", "c"]);
  });
});

describe("day boarding edits", () => {
  const records = [day("2026-12-01"), day("2026-12-02"), day("2026-12-03", { status: "absent" })];

  it("adds and removes days and applies a rate", () => {
    const [edit] = dayEditsFrom(["d1"], records);
    expect(edit!.dates).toEqual(["2026-12-01", "2026-12-02"]);
    const out = applyDayEdits(records, [
      { ...edit!, dates: ["2026-12-02", "2026-12-04"], rate: "500", rateChanged: true },
    ]);
    const present = out.filter((r) => r.status === "present");
    expect(present.map((r) => [r.date, r.rate_override])).toEqual([
      ["2026-12-02", 500],
      ["2026-12-04", 500],
    ]);
    expect(out.find((r) => r.date === "2026-12-03")?.status).toBe("absent");
  });

  it("leaves per-day special rates alone until the rate is changed", () => {
    const recs = [day("2026-12-01", { rate_override: 400 }), day("2026-12-02")];
    const [edit] = dayEditsFrom(["d1"], recs);
    expect(edit!.rate).toBe("");
    const out = applyDayEdits(recs, [edit!]);
    expect(out.map((r) => r.rate_override)).toEqual([400, null]);
  });
});

describe("extra charges", () => {
  it("saves early entry / late exit on the stay and bills them as their own lines", () => {
    const s = stay();
    const edit = {
      ...stayEditFrom(s),
      extras: [
        { label: "Early entry", amount: "500" },
        { label: "", amount: "300" },
        { label: "Blank", amount: "" },
      ],
    };
    const patch = stayPatch(s, edit)!;
    expect(patch.extra_charges).toEqual([
      { label: "Early entry", amount: 500 },
      { label: "Extra charge", amount: 300 },
    ]);
    const saved = applyStayEdit(s, edit);
    expect(stayEditFrom(saved).extras).toEqual([
      { label: "Early entry", amount: "500" },
      { label: "Extra charge", amount: "300" },
    ]);
    expect(stayPatch(saved, stayEditFrom(saved))).toBeNull();

    const bill = calculateBill({
      month: "2026-12",
      dogs: [{ id: "d1", name: "Mustang" }],
      rates,
      dayRecords: [],
      stays: [saved],
    });
    expect(bill.lines.map((l) => [l.kind, l.description, l.amount])).toEqual([
      ["night", "Home boarding 20 Dec 2026 to 23 Dec 2026: 3 nights (estimate)", 6000],
      ["extra", "Early entry (stay 20 Dec 2026 to 23 Dec 2026)", 500],
      ["extra", "Extra charge (stay 20 Dec 2026 to 23 Dec 2026)", 300],
    ]);
    expect(bill.total).toBe(6800);
  });

  it("bills extras in the month the stay ends", () => {
    const s = stay({
      planned_start: "2026-12-30",
      planned_end: "2027-01-02",
      extra_charges: [{ label: "Late exit", amount: 400 }],
    });
    const calc = (month: string) =>
      calculateBill({ month, dogs: [{ id: "d1", name: "M" }], rates, dayRecords: [], stays: [s] });
    expect(calc("2026-12").lines.some((l) => l.kind === "extra")).toBe(false);
    expect(calc("2027-01").lines.filter((l) => l.kind === "extra")).toHaveLength(1);
  });

  it("rejects a non-positive amount", () => {
    expect(
      stayEditError({ ...stayEditFrom(stay()), extras: [{ label: "x", amount: "-5" }] }),
    ).toMatch(/above 0/);
  });
});
