import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";

const calls = vi.hoisted(() => ({ rpc: [] as unknown[], sent: [] as unknown[] }));
const data: Record<string, unknown[]> = {
  dogs: [{ id: "d1", name: "Churro" }],
  stays: [
    {
      id: "s1",
      dog_id: "d1",
      planned_start: "2026-11-20",
      planned_end: "2026-11-23",
      actual_start: null,
      actual_end: null,
      status: "completed",
      night_rate_override: null,
      imported: false,
    },
  ],
  bill_date_changes: [],
};
vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    from: (table: string) => {
      const q: Record<string, unknown> = {};
      for (const m of ["select", "eq", "in", "order"]) q[m] = () => q;
      q["then"] = (resolve: (v: unknown) => unknown) =>
        Promise.resolve({ data: data[table] ?? [], error: null }).then(resolve);
      return q;
    },
    rpc: (name: string, args: unknown) => {
      calls.rpc.push([name, args]);
      return Promise.resolve({ data: "changes_requested", error: null });
    },
  },
}));
vi.mock("@/lib/bills", async (orig) => ({
  ...(await orig<typeof import("@/lib/bills")>()),
  sendBillToClient: async (b: { id: string }) => {
    calls.sent.push(b.id);
    return { ok: true };
  },
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() } }));

import { ClientDateCheck, DateReviewPanel } from "./DateReview";
import type { Bill } from "@/lib/types";

const bill: Bill = {
  id: "b1",
  bill_number: 7,
  parent_id: "p1",
  month: "2026-11",
  lines: [
    {
      dog_id: "d1",
      dog_name: "Churro",
      kind: "day",
      description: "Day boarding: 2 days",
      quantity: 2,
      rate: 650,
      amount: 1300,
      estimate: false,
      dates: ["2026-11-03", "2026-11-04"],
    },
    {
      dog_id: "d1",
      dog_name: "Churro",
      kind: "night",
      description: "Home boarding",
      quantity: 3,
      rate: 1000,
      amount: 3000,
      estimate: false,
      stay_id: "s1",
      dates: ["2026-11-20", "2026-11-21", "2026-11-22"],
    },
  ],
  subtotal: 4300,
  advance_applied: 0,
  total: 4300,
  paid: 0,
  has_estimate: false,
  status: "pending",
  review_status: "awaiting_client",
  client_note: null,
  client_reviewed_at: null,
  finalized_at: null,
  generated_at: "2026-12-01T00:00:00Z",
  sent_at: null,
};

const wrap = (ui: React.ReactNode) =>
  render(<QueryClientProvider client={new QueryClient()}>{ui}</QueryClientProvider>);

it("lets the client flag a day, correct a stay and send the changes", async () => {
  const onDone = vi.fn();
  wrap(<ClientDateCheck bill={bill} onDone={onDone} />);
  await screen.findByText(/Check your dates before paying/);
  expect(screen.getByRole("button", { name: "Dates are correct" })).toBeTruthy();

  fireEvent.click(screen.getByRole("button", { name: /4\/11/ }));
  fireEvent.click(screen.getByRole("button", { name: "Different dates" }));
  fireEvent.change(screen.getByLabelText("Picked up"), { target: { value: "2026-11-22" } });
  fireEvent.click(screen.getByRole("button", { name: "Send changes to WoofAbode" }));

  await waitFor(() => expect(onDone).toHaveBeenCalled());
  expect(calls.rpc).toEqual([
    [
      "submit_bill_review",
      {
        _bill_id: "b1",
        _note: "",
        _changes: [
          { change: "day_remove", dog_id: "d1", date: "2026-11-04" },
          {
            change: "stay_dates",
            dog_id: "d1",
            stay_id: "s1",
            current_start: "2026-11-20",
            current_end: "2026-11-23",
            proposed_start: "2026-11-20",
            proposed_end: "2026-11-22",
          },
        ],
      },
    ],
  ]);
});

it("makes the admin decide every change before the final bill", async () => {
  data["bill_date_changes"] = [
    {
      id: "c1",
      bill_id: "b1",
      dog_id: "d1",
      change: "day_remove",
      date: "2026-11-04",
      status: "pending",
      admin_note: null,
    },
  ];
  wrap(
    <DateReviewPanel
      bill={{ ...bill, review_status: "changes_requested" }}
      isAdmin
      onDone={vi.fn()}
    />,
  );
  await screen.findByText("Churro did not come on 4 Nov 2026");
  expect(screen.getByRole("button", { name: "Accept" })).toBeTruthy();
  expect(
    (screen.getByRole("button", { name: "Make final bill" }) as HTMLButtonElement).disabled,
  ).toBe(true);
});

it("keeps a draft with the admin until they send it to the client", async () => {
  data["bill_date_changes"] = [];
  const draft = { ...bill, review_status: "draft" as const };
  const onDone = vi.fn();
  const { container, unmount } = wrap(
    <DateReviewPanel bill={draft} isAdmin={false} onDone={onDone} />,
  );
  await new Promise((r) => setTimeout(r, 0));
  expect(container.textContent).toBe("");
  unmount();

  wrap(<DateReviewPanel bill={draft} isAdmin onDone={onDone} />);
  await screen.findByText(/the client can't see this bill yet/);
  fireEvent.click(screen.getByRole("button", { name: "Send to client to check dates" }));
  await waitFor(() => expect(onDone).toHaveBeenCalled());
  expect(calls.sent).toEqual(["b1"]);
});
