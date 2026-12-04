// Clients check the boarding dates on a bill before paying; the admin accepts or rejects any
// changes they ask for and then makes the bill final. Only a final bill can be paid by the client.
// Paid bills are never changed.

import { supabase } from "@/integrations/supabase/client";
import type { BillLine } from "./billing";
import { generateBill, monthsOfStay, rebillMonths, type GenerateResult } from "./bills";
import { daysBetween, formatDate, formatMonth, toISTDate } from "./dates";
import type { Bill, BillDateChange, ReviewStatus, StayRow } from "./types";

export { nextReviewStatus } from "./billing";

/** A change the client is about to send (before it has an id). */
export type DraftChange =
  | { change: "day_remove" | "day_add"; dog_id: string; date: string }
  | {
      change: "stay_dates";
      dog_id: string;
      stay_id: string;
      current_start: string;
      current_end: string;
      proposed_start: string;
      proposed_end: string;
    };

/** Billed day boarding dates per dog, from the bill's lines. */
export function billedDays(lines: BillLine[]): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const l of lines) {
    if (l.kind !== "day") continue;
    const dates = [...(out.get(l.dog_id) ?? []), ...(l.dates ?? [])];
    out.set(l.dog_id, [...new Set(dates)].sort());
  }
  return out;
}

/** Stay ids on the bill, in the order they appear. */
export function billedStayIds(lines: BillLine[]): string[] {
  return [...new Set(lines.filter((l) => l.stay_id).map((l) => l.stay_id as string))];
}

/** One-line description of a change, for the client and the admin. */
export function describeChange(
  c: Pick<BillDateChange, "change"> & Partial<BillDateChange>,
  dogName: string,
): string {
  if (c.change === "day_remove") return `${dogName} did not come on ${formatDate(c.date)}`;
  if (c.change === "day_add") return `${dogName} also came on ${formatDate(c.date)}`;
  const from = `${formatDate(c.current_start)} to ${formatDate(c.current_end)}`;
  const to = `${formatDate(c.proposed_start)} to ${formatDate(c.proposed_end)}`;
  return `${dogName}'s home boarding was ${to}, not ${from}`;
}

/**
 * Database fields that move a stay to new dates. Planned dates take the new dates. Actual
 * start/end times, when recorded, move by the same number of days so the time of day is kept.
 */
export function stayDateUpdate(
  stay: Pick<StayRow, "actual_start" | "actual_end">,
  start: string,
  end: string,
): {
  planned_start: string;
  planned_end: string;
  actual_start?: string;
  actual_end?: string;
} {
  const shift = (ts: string, to: string) => {
    const days = daysBetween(toISTDate(ts), to);
    return new Date(new Date(ts).getTime() + days * 86_400_000).toISOString();
  };
  return {
    planned_start: start,
    planned_end: end,
    ...(stay.actual_start ? { actual_start: shift(stay.actual_start, start) } : {}),
    ...(stay.actual_end ? { actual_end: shift(stay.actual_end, end) } : {}),
  };
}

/** Client: confirm the dates (no changes, no note) or send changes. Returns the new status. */
export async function submitReview(
  billId: string,
  changes: DraftChange[],
  note: string,
): Promise<{ ok: true; status: ReviewStatus } | { ok: false; reason: string }> {
  const { data, error } = await supabase.rpc("submit_bill_review", {
    _bill_id: billId,
    _changes: changes,
    _note: note,
  });
  if (error) return { ok: false, reason: error.message };
  return { ok: true, status: data as ReviewStatus };
}

/**
 * Admin: accept a change (updates the attendance or stay, then recalculates the bills it touches)
 * or reject it. The bill stays "changes_requested" until the admin makes it final.
 */
export async function decideChange(
  bill: Bill,
  change: BillDateChange,
  accept: boolean,
  adminNote: string,
): Promise<{ ok: true; results: GenerateResult[] } | { ok: false; reason: string }> {
  if (bill.status === "paid") return { ok: false, reason: "This bill is already paid." };
  const results: GenerateResult[] = [];
  if (accept) {
    if (change.change === "day_remove" && change.date) {
      const { error } = await supabase
        .from("day_boarding")
        .delete()
        .eq("dog_id", change.dog_id)
        .eq("date", change.date);
      if (error) return { ok: false, reason: error.message };
    } else if (change.change === "day_add" && change.date) {
      const { error } = await supabase.from("day_boarding").upsert(
        {
          dog_id: change.dog_id,
          date: change.date,
          status: "present" as const,
          marked_at: new Date().toISOString(),
        },
        { onConflict: "dog_id,date" },
      );
      if (error) return { ok: false, reason: error.message };
    } else if (
      change.change === "stay_dates" &&
      change.stay_id &&
      change.proposed_start &&
      change.proposed_end
    ) {
      const { data: before, error: readErr } = await supabase
        .from("stays")
        .select("*")
        .eq("id", change.stay_id)
        .single();
      if (readErr) return { ok: false, reason: readErr.message };
      const { data: after, error } = await supabase
        .from("stays")
        .update(stayDateUpdate(before as StayRow, change.proposed_start, change.proposed_end))
        .eq("id", change.stay_id)
        .select("*")
        .single();
      if (error) return { ok: false, reason: error.message };
      // Other months the stay touches (before or after the change) get their bills refreshed.
      const otherMonths = [
        ...monthsOfStay(before as StayRow),
        ...monthsOfStay(after as StayRow),
      ].filter((m) => m !== bill.month);
      results.push(...(await rebillMonths(bill.parent_id, otherMonths)));
    }
  }
  const { error } = await supabase
    .from("bill_date_changes")
    .update({
      status: accept ? "accepted" : "rejected",
      admin_note: adminNote.trim() || null,
      decided_at: new Date().toISOString(),
    })
    .eq("id", change.id);
  if (error) return { ok: false, reason: error.message };
  if (accept) results.unshift(await generateBill(bill.parent_id, bill.month));
  return { ok: true, results };
}

/** Admin: recalculate and make the bill final, so the client can pay it. */
export async function finalizeBill(bill: Bill): Promise<GenerateResult> {
  const res = await generateBill(bill.parent_id, bill.month, { finalize: true });
  if (!res.ok) return res;
  await supabase.from("notifications").insert({
    user_id: bill.parent_id,
    title: `Your final bill for ${formatMonth(bill.month)} is ready to pay`,
    body: `Total due: ₹${Math.round(Number(res.bill.total) - Number(res.bill.paid)).toLocaleString("en-IN")}`,
    link: `/bills/${bill.id}`,
  });
  return res;
}
