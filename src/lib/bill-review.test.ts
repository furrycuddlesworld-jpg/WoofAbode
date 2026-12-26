import { describe, expect, it, vi } from "vitest";

vi.mock("@/integrations/supabase/client", () => ({ supabase: {} }));

import {
  billedDays,
  billedStayIds,
  describeChange,
  nextReviewStatus,
  stayDateUpdate,
} from "./bill-review";
import type { BillLine } from "./billing";

const day = (dog: string, dates: string[]): BillLine => ({
  dog_id: dog,
  dog_name: dog,
  kind: "day",
  description: "",
  quantity: dates.length,
  rate: 600,
  amount: 600 * dates.length,
  estimate: false,
  dates,
});
const night: BillLine = {
  dog_id: "a",
  dog_name: "a",
  kind: "night",
  description: "",
  quantity: 2,
  rate: 1000,
  amount: 2000,
  estimate: false,
  stay_id: "s1",
  dates: ["2026-11-10", "2026-11-11"],
};

describe("nextReviewStatus", () => {
  const lines = [day("a", ["2026-11-03"])];
  const final = { review_status: "final" as const, paid: 0, lines, total: 600 };

  it("keeps a new bill as a draft for the admin", () => {
    expect(nextReviewStatus(null, { lines, total: 600 })).toBe("draft");
  });
  it("keeps a draft a draft when recalculated", () => {
    expect(nextReviewStatus({ ...final, review_status: "draft" }, { lines: [], total: 0 })).toBe(
      "draft",
    );
  });
  it("finalize always makes it final", () => {
    expect(
      nextReviewStatus(
        { ...final, review_status: "changes_requested" },
        { lines, total: 600 },
        true,
      ),
    ).toBe("final");
    expect(nextReviewStatus(null, { lines, total: 600 }, true)).toBe("final");
  });
  it("keeps the client's state while they or the admin are working on it", () => {
    expect(
      nextReviewStatus({ ...final, review_status: "awaiting_client" }, { lines: [], total: 0 }),
    ).toBe("awaiting_client");
    expect(
      nextReviewStatus({ ...final, review_status: "changes_requested" }, { lines: [], total: 0 }),
    ).toBe("changes_requested");
  });
  it("keeps a final bill final when nothing changed", () => {
    expect(nextReviewStatus(final, { lines: [day("a", ["2026-11-03"])], total: 600 })).toBe(
      "final",
    );
  });
  it("sends a changed final bill back to the client", () => {
    expect(
      nextReviewStatus(final, { lines: [day("a", ["2026-11-03", "2026-11-04"])], total: 1200 }),
    ).toBe("awaiting_client");
  });
  it("keeps a partly paid bill final", () => {
    expect(nextReviewStatus({ ...final, paid: 100 }, { lines: [], total: 0 })).toBe("final");
  });
  it("treats bills from before the date check as final", () => {
    expect(nextReviewStatus({ ...final, review_status: null }, { lines, total: 600 })).toBe(
      "final",
    );
  });
});

describe("billed dates", () => {
  it("collects day boarding dates per dog, sorted and unique", () => {
    const m = billedDays([
      day("a", ["2026-11-05", "2026-11-03"]),
      day("a", ["2026-11-04", "2026-11-03"]),
      night,
    ]);
    expect(m.get("a")).toEqual(["2026-11-03", "2026-11-04", "2026-11-05"]);
  });
  it("lists stays on the bill once", () => {
    expect(billedStayIds([night, { ...night, rate: 900 }, day("a", [])])).toEqual(["s1"]);
  });
});

describe("describeChange", () => {
  it("says what the client asked for", () => {
    expect(describeChange({ change: "day_remove", date: "2026-11-03" }, "Churro")).toBe(
      "Churro did not come on 3 Nov 2026",
    );
    expect(describeChange({ change: "day_add", date: "2026-11-04" }, "Churro")).toBe(
      "Churro also came on 4 Nov 2026",
    );
    expect(
      describeChange(
        {
          change: "stay_dates",
          current_start: "2026-11-10",
          current_end: "2026-11-12",
          proposed_start: "2026-11-10",
          proposed_end: "2026-11-11",
        },
        "Tori",
      ),
    ).toBe("Tori's home boarding was 10 Nov 2026 to 11 Nov 2026, not 10 Nov 2026 to 12 Nov 2026");
  });
});

describe("stayDateUpdate", () => {
  it("moves planned dates only when the stay hasn't started", () => {
    expect(
      stayDateUpdate({ actual_start: null, actual_end: null }, "2026-11-10", "2026-11-12"),
    ).toEqual({
      planned_start: "2026-11-10",
      planned_end: "2026-11-12",
    });
  });
  it("shifts recorded start and end times by whole days, keeping the time of day", () => {
    // 10 Nov 10:00 IST and 12 Nov 18:30 IST
    const u = stayDateUpdate(
      { actual_start: "2026-11-10T04:30:00.000Z", actual_end: "2026-11-12T13:00:00.000Z" },
      "2026-11-09",
      "2026-11-11",
    );
    expect(u.actual_start).toBe("2026-11-09T04:30:00.000Z");
    expect(u.actual_end).toBe("2026-11-11T13:00:00.000Z");
  });
  it("uses the India date of a late-evening drop-off", () => {
    // 22:00 IST on 10 Nov is 16:30 UTC the same day; 01:00 IST on 11 Nov is 19:30 UTC on 10 Nov.
    const u = stayDateUpdate(
      { actual_start: "2026-11-10T19:30:00.000Z", actual_end: null },
      "2026-11-12",
      "2026-11-13",
    );
    expect(u.actual_start).toBe("2026-11-11T19:30:00.000Z"); // 01:00 IST on 12 Nov
    expect(u.actual_end).toBeUndefined();
  });
});
