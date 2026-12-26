import { beforeEach, expect, it, vi } from "vitest";
const mock = vi.hoisted(() => ({
  writes: 0,
  last: null as unknown,
  data: {} as Record<string, unknown>,
  rows: [] as unknown[],
  upsertErrors: [] as string[],
}));
vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    from: (table: string) => {
      const query: Record<string, unknown> = {};
      let one = false;
      for (const method of ["select", "eq", "neq", "in", "gte", "lte"]) query[method] = () => query;
      for (const method of ["maybeSingle", "single"])
        query[method] = () => {
          one = true;
          return query;
        };
      let failWith: string | undefined;
      let written: unknown;
      query["upsert"] = (row: unknown) => {
        written = row;
        mock.writes++;
        mock.last = row;
        mock.rows.push(row);
        failWith = mock.upsertErrors.shift();
        return query;
      };
      query["insert"] = () => {
        mock.writes++;
        return query;
      };
      query["then"] = (resolve: (value: unknown) => unknown) =>
        Promise.resolve(
          failWith
            ? { data: null, error: { message: failWith } }
            : {
                // A single saved row answers maybeSingle(); list queries of the same table see none.
                data: one
                  ? (written ?? mock.data[table] ?? null)
                  : Array.isArray(mock.data[table])
                    ? mock.data[table]
                    : [],
                error: null,
              },
        ).then(resolve);
      return query;
    },
  },
}));
import { generateBill } from "./bills";

beforeEach(() => {
  mock.writes = 0;
  mock.rows = [];
  mock.upsertErrors = [];
  mock.data = {
    dogs: [{ id: "dog", name: "Miso" }],
    bills: null,
    rates: [],
    dog_rates: [],
    day_boarding: [{ dog_id: "dog", date: "2026-11-01", status: "present", imported: false }],
    stays: [],
    advances: [],
  };
});
it("blocks generation and writes nothing when an attended dog has no effective rate", async () => {
  expect(await generateBill("parent", "2026-11")).toEqual({
    ok: false,
    reason: "Set rate for Miso first",
  });
  expect(mock.writes).toBe(0);
});
it("bills stays booked in the app and unpaid spreadsheet stays, but not paid spreadsheet stays", async () => {
  const base = {
    dog_id: "dog",
    actual_start: null,
    actual_end: null,
    status: "completed",
    night_rate_override: null,
    override_reason: null,
    notes: null,
    imported_amount: null,
    imported_paid: null,
    created_at: "",
  };
  mock.data = {
    ...mock.data,
    day_boarding: [],
    dog_rates: [
      {
        id: "r",
        dog_id: "dog",
        service: "home",
        rate: 1000,
        effective_from: "2026-01-01",
        created_at: "",
      },
    ],
    stays: [
      {
        ...base,
        id: "app",
        planned_start: "2026-11-14",
        planned_end: "2026-11-15",
        imported: false,
      },
      {
        ...base,
        id: "sheet",
        planned_start: "2026-11-20",
        planned_end: "2026-11-23",
        imported: true,
        imported_amount: 5100,
        imported_paid: false,
      },
      {
        ...base,
        id: "paid",
        planned_start: "2026-11-25",
        planned_end: "2026-11-26",
        imported: true,
        imported_amount: 900,
        imported_paid: true,
      },
    ],
  };
  const res = await generateBill("parent", "2026-11");
  expect(res.ok).toBe(true);
  const saved = mock.last as {
    subtotal: number;
    lines: { stay_id?: string; amount: number; special_rate?: boolean }[];
  };
  expect(saved.lines.map((l) => [l.stay_id, l.amount, Boolean(l.special_rate)])).toEqual([
    ["app", 1000, false],
    ["sheet", 5100, false],
  ]);
  expect(saved.subtotal).toBe(6100);
});

const withDayRate = () => ({
  ...mock.data,
  dog_rates: [
    {
      id: "r",
      dog_id: "dog",
      service: "day",
      rate: 750,
      effective_from: "2026-01-01",
      created_at: "",
    },
  ],
});
it("makes a new bill as a draft that only the admin sees", async () => {
  mock.data = withDayRate();
  const res = await generateBill("parent", "2026-11");
  expect(res.ok).toBe(true);
  expect((mock.last as { review_status: string }).review_status).toBe("draft");
  expect(mock.writes).toBe(1); // no notification to the client
});
it("sends a new bill to the client as before when the database doesn't know drafts yet", async () => {
  mock.data = withDayRate();
  mock.upsertErrors = [
    'new row for relation "bills" violates check constraint "bills_review_status_check"',
  ];
  const res = await generateBill("parent", "2026-11");
  expect(res.ok).toBe(true);
  expect((mock.last as { review_status: string }).review_status).toBe("awaiting_client");
  if (res.ok) expect(res.warnings.join(" ")).toMatch(/0014_bill_drafts/);
});
it("makes the bill final when the admin finalizes it", async () => {
  mock.data = {
    ...withDayRate(),
    bills: {
      id: "b",
      parent_id: "parent",
      month: "2026-11",
      status: "pending",
      review_status: "changes_requested",
      paid: 0,
      lines: [],
      total: 0,
    },
  };
  const res = await generateBill("parent", "2026-11", { finalize: true });
  expect(res.ok).toBe(true);
  const saved = mock.last as { review_status: string; finalized_at?: string };
  expect(saved.review_status).toBe("final");
  expect(saved.finalized_at).toBeTruthy();
});
it("never changes a paid bill, even when finalizing", async () => {
  mock.data = {
    ...withDayRate(),
    bills: {
      id: "b",
      parent_id: "parent",
      month: "2026-11",
      status: "paid",
      review_status: "final",
      paid: 750,
      lines: [],
      total: 750,
    },
  };
  const res = await generateBill("parent", "2026-11", { finalize: true });
  expect(res.ok).toBe(false);
  expect(mock.writes).toBe(0);
});
it("still updates the charges when the date-check columns don't exist yet", async () => {
  mock.data = {
    ...withDayRate(),
    bills: {
      id: "b",
      parent_id: "parent",
      month: "2026-11",
      status: "pending",
      paid: 0,
      lines: [],
      total: 0,
    },
  };
  mock.upsertErrors = ["Could not find the 'review_status' column of 'bills' in the schema cache"];
  const res = await generateBill("parent", "2026-11");
  expect(res.ok).toBe(true);
  expect(mock.rows).toHaveLength(2);
  const retried = mock.rows[1] as Record<string, unknown>;
  expect(retried).not.toHaveProperty("review_status");
  expect(retried["total"]).toBe(750);
  if (res.ok) expect(res.warnings.join(" ")).toMatch(/0009_client_bill_date_review/);
});
it("reports other save errors instead of retrying", async () => {
  mock.data = withDayRate();
  mock.upsertErrors = ["permission denied for table bills"];
  expect(await generateBill("parent", "2026-11")).toEqual({
    ok: false,
    reason: "permission denied for table bills",
  });
  expect(mock.rows).toHaveLength(1);
});

import { staysForBilling } from "./bills";
it("spreads an unpaid spreadsheet stay's amount over its nights", () => {
  const base = {
    dog_id: "dog",
    actual_start: null,
    actual_end: null,
    status: "completed" as const,
    night_rate_override: null,
    override_reason: null,
    notes: null,
    created_at: "",
  };
  const out = staysForBilling([
    {
      ...base,
      id: "a",
      planned_start: "2026-10-30",
      planned_end: "2026-11-02",
      imported: true,
      imported_amount: 5100,
      imported_paid: false,
    },
    {
      ...base,
      id: "b",
      planned_start: "2026-11-05",
      planned_end: "2026-11-05",
      imported: true,
      imported_amount: 750,
      imported_paid: false,
    },
    {
      ...base,
      id: "c",
      planned_start: "2026-11-07",
      planned_end: "2026-11-08",
      imported: true,
      imported_amount: 900,
      imported_paid: true,
    },
    {
      ...base,
      id: "d",
      planned_start: "2026-11-09",
      planned_end: "2026-11-10",
      imported: false,
      imported_amount: null,
      imported_paid: null,
      night_rate_override: "1200" as unknown as number,
    },
    {
      ...base,
      id: "e",
      planned_start: "2026-11-09",
      planned_end: "2026-11-10",
      imported: false,
      imported_amount: null,
      imported_paid: null,
      status: "cancelled",
    },
  ]);
  expect(out.map((s) => [s.id, s.night_rate_override, Boolean(s.imported)])).toEqual([
    ["a", 1700, true],
    ["b", 750, true],
    ["d", 1200, false],
  ]);
});
