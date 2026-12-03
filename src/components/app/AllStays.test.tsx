import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";

const data: Record<string, unknown[]> = {
  stays: [
    {
      id: "s1",
      dog_id: "d1",
      planned_start: "2026-12-10",
      planned_end: "2026-12-13",
      actual_start: null,
      actual_end: null,
      status: "scheduled",
      night_rate_override: null,
      override_reason: null,
      notes: null,
      imported: false,
      imported_amount: null,
      imported_paid: null,
      created_at: "",
    },
    {
      id: "s2",
      dog_id: "d1",
      planned_start: "2026-11-01",
      planned_end: "2026-11-03",
      actual_start: null,
      actual_end: null,
      status: "completed",
      night_rate_override: 900,
      override_reason: "long stay",
      notes: null,
      imported: false,
      imported_amount: null,
      imported_paid: null,
      created_at: "",
    },
  ],
  bills: [
    {
      id: "b1",
      parent_id: "p1",
      month: "2026-11",
      status: "paid",
      lines: [{ stay_id: "s2", amount: 1800 }],
    },
  ],
  payments: [],
  profiles: [{ id: "p1", full_name: "Asha", email: "a@example.com" }],
  dog_rates: [
    {
      id: "r1",
      dog_id: "d1",
      service: "home",
      rate: 1000,
      effective_from: "2026-01-01",
      created_at: "",
    },
  ],
  rates: [],
};
vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    from: (table: string) => {
      const q: Record<string, unknown> = {};
      for (const m of ["select", "eq", "neq", "in", "order", "gte", "lte"]) q[m] = () => q;
      q["then"] = (resolve: (v: unknown) => unknown) =>
        Promise.resolve({ data: data[table] ?? [], error: null }).then(resolve);
      return q;
    },
  },
}));
import { AllStays } from "./AllStays";

it("lists upcoming stays with parent, charges and payment status", async () => {
  const dog = { id: "d1", owner_id: "p1", name: "Miso", active: true } as never;
  render(
    <QueryClientProvider client={new QueryClient()}>
      <AllStays dogs={[dog]} />
    </QueryClientProvider>,
  );
  // Default filter: upcoming and staying now.
  expect(await screen.findByText("Not billed yet")).toBeInTheDocument();
  expect(screen.getAllByText("₹3,000")).toHaveLength(2); // row and footer total
  expect(screen.getByText("Asha")).toBeInTheDocument();
  expect(screen.queryByText("Paid")).not.toBeInTheDocument();
});
