import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";

import type { Bill, StayRow } from "@/lib/types";

const calls = vi.hoisted(() => ({
  updates: [] as unknown[],
  generated: [] as unknown[],
}));

const baseStay = {
  dog_id: "d1",
  actual_start: null,
  actual_end: null,
  status: "completed",
  override_reason: null,
  notes: null,
  imported: false,
  imported_amount: null,
  imported_paid: null,
  created_at: "2026-12-01T00:00:00Z",
} as const;
const stays: StayRow[] = [
  {
    ...baseStay,
    id: "s1",
    planned_start: "2026-12-20",
    planned_end: "2026-12-23",
    night_rate_override: null,
  },
  {
    ...baseStay,
    id: "s2",
    planned_start: "2026-12-22",
    planned_end: "2026-12-23",
    night_rate_override: 750,
  },
];

vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    from: (table: string) => {
      const q: Record<string, unknown> = {};
      for (const m of ["select", "eq", "in", "neq", "order"]) q[m] = () => q;
      q["update"] = (patch: unknown) => {
        calls.updates.push([table, patch]);
        return q;
      };
      q["then"] = (resolve: (v: unknown) => unknown) =>
        Promise.resolve({
          data: table === "dogs" ? [{ id: "d1", name: "Mustang" }] : [],
          error: null,
        }).then(resolve);
      return q;
    },
  },
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() } }));
vi.mock("@/lib/bills", async (orig) => {
  const real = await orig<typeof import("@/lib/bills")>();
  return {
    ...real,
    loadBillInputs: async (_p: string, _m: string, dogs: { id: string; name: string }[]) => ({
      ok: true,
      dogs,
      rates: [
        {
          id: "r1",
          dog_id: "d1",
          effective_from: "2026-01-01",
          day_rate: 600,
          night_rate: 2000,
          same_day_rate: 750,
        },
      ],
      dayRecords: [],
      stays,
      advanceAvailable: 0,
    }),
    rebillMonths: async () => [],
    generateBill: async (...args: unknown[]) => {
      calls.generated.push(args);
      return { ok: true, bill: {}, warnings: [] };
    },
  };
});

import { RecalculateBill } from "./RecalculateBill";

const bill = {
  id: "b69",
  bill_number: 69,
  parent_id: "p1",
  month: "2026-12",
  lines: [],
  subtotal: 6750,
  advance_applied: 0,
  total: 6750,
  paid: 0,
  has_estimate: false,
  status: "pending",
  review_status: "awaiting_client",
} as unknown as Bill;

it("lets the admin fix dates and amounts, previews the total, then regenerates", async () => {
  const onDone = vi.fn();
  render(
    <QueryClientProvider client={new QueryClient()}>
      <RecalculateBill bill={bill} open onOpenChange={() => {}} onDone={onDone} />
    </QueryClientProvider>,
  );
  await screen.findByText("Home boarding");
  expect(screen.getAllByText("Mustang")).toHaveLength(2);
  // Now and New total both start at ₹6,750.
  expect(screen.getAllByText("₹6,750")).toHaveLength(2);

  // Remove the duplicate stay and change the first one to 20 to 22 Dec at ₹1,800.
  fireEvent.click(screen.getAllByRole("checkbox")[1]!);
  fireEvent.change(screen.getAllByLabelText("Mustang stay to")[0]!, {
    target: { value: "2026-12-22" },
  });
  fireEvent.change(screen.getAllByLabelText("Mustang stay rate")[0]!, {
    target: { value: "1800" },
  });
  expect(screen.getByText("₹3,600 on this bill")).toBeTruthy();

  // Add an early entry charge.
  fireEvent.click(screen.getAllByText(/Add extra charge/)[0]!);
  fireEvent.change(screen.getByLabelText("Mustang extra charge amount"), {
    target: { value: "500" },
  });
  expect(screen.getByText("₹4,100 on this bill")).toBeTruthy();
  expect(
    screen.getByText("₹4,100", { selector: ".font-semibold > span.tabular-nums" }),
  ).toBeTruthy();

  fireEvent.click(screen.getByText(/Make it the final bill now/));
  fireEvent.click(screen.getByText("Save and recalculate"));
  await waitFor(() => expect(onDone).toHaveBeenCalled());
  expect(calls.updates).toEqual([
    [
      "stays",
      {
        planned_end: "2026-12-22",
        night_rate_override: 1800,
        override_reason: "Changed on the bill",
        extra_charges: [{ label: "Early entry", amount: 500 }],
      },
    ],
    ["stays", { status: "cancelled" }],
  ]);
  expect(calls.generated).toEqual([["p1", "2026-12", { finalize: true }]]);
});
