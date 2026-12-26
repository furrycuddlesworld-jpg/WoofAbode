// Creating and refreshing monthly bills in the database. The money rules live in billing.ts.

import { supabase } from "@/integrations/supabase/client";
import {
  billStatus,
  calculateBill,
  nextReviewStatus,
  normalizeExtras,
  stayDates,
  stayNights,
  type Stay,
} from "./billing";
import { addDays, eachDate, firstDayOfMonth, formatMonth, lastDayOfMonth, monthOf } from "./dates";
import type { Advance, Bill, DayBoarding, Dog, Rate, StayRow } from "./types";
import { pricingRows, type DogRate } from "./dog-rates";

export type GenerateResult =
  { ok: true; bill: Bill; warnings: string[] } | { ok: false; reason: string };

/**
 * Creates or refreshes one parent's bill for a month. A bill that is already fully paid is left alone.
 * Imported history is billed only for stays still unpaid in the spreadsheet (see staysForBilling).
 * The client checks the dates before paying: see nextReviewStatus for how a recalculation
 * affects that, and pass finalize to make the bill final (payable).
 */
export async function generateBill(
  parentId: string,
  month: string,
  opts: { finalize?: boolean } = {},
): Promise<GenerateResult> {
  const { data: dogsData, error: dogsErr } = await supabase
    .from("dogs")
    .select("id, name")
    .eq("owner_id", parentId);
  if (dogsErr) return { ok: false, reason: dogsErr.message };
  const dogs = (dogsData ?? []) as Pick<Dog, "id" | "name">[];
  if (dogs.length === 0) return { ok: false, reason: "This parent has no dogs." };

  const { data: existingData } = await supabase
    .from("bills")
    .select("*")
    .eq("parent_id", parentId)
    .eq("month", month)
    .maybeSingle();
  const existing = existingData as Bill | null;
  if (existing && existing.status === "paid") {
    return {
      ok: false,
      reason: `The ${formatMonth(month)} bill is already paid, so it was not changed.`,
    };
  }

  const inputs = await loadBillInputs(parentId, month, dogs);
  if (!inputs.ok) return inputs;
  const calc = billFromInputs(month, inputs);

  if (calc.missingRateDogs.length)
    return {
      ok: false,
      reason: calc.missingRateDogs.map((name) => `Set rate for ${name} first`).join(". "),
    };
  if (!existing && calc.lines.length === 0) {
    return { ok: false, reason: `No charges for ${formatMonth(month)}, so no bill was made.` };
  }

  const paid = existing ? Number(existing.paid) : 0;
  const reviewStatus = nextReviewStatus(existing, calc, opts.finalize);
  // Before migration 0009 runs, bills have no review_status column (see saveBill).
  const reviewReady = !existing || "review_status" in existing;
  const reopened =
    reviewReady && existing?.review_status === "final" && reviewStatus === "awaiting_client";
  const row = {
    parent_id: parentId,
    month,
    lines: calc.lines,
    subtotal: calc.subtotal,
    advance_applied: calc.advance_applied,
    total: calc.total,
    paid,
    has_estimate: calc.has_estimate,
    status: billStatus(calc.total, paid),
    review_status: reviewStatus,
    ...(reviewStatus === "final" && existing?.review_status !== "final"
      ? { finalized_at: new Date().toISOString() }
      : {}),
    ...(reviewStatus === "awaiting_client" ? { finalized_at: null } : {}),
    generated_at: new Date().toISOString(),
  };
  const saved = await saveBill(row);
  if (!saved.ok) return saved;
  const bill = saved.bill;
  if (saved.draftMissing) {
    calc.warnings.push(
      "Draft bills aren't switched on in the database yet, so this bill went straight to the client. Ask Lovable to run the migration 0014_bill_drafts.sql.",
    );
  }
  if (!saved.reviewColumns) {
    calc.warnings.push(
      "The date check isn't switched on in the database yet. Ask Lovable to run the migration 0009_client_bill_date_review.sql.",
    );
  }

  if (bill.review_status === "awaiting_client" && reopened) {
    await notifyDateCheck(bill, true);
  }

  return { ok: true, bill, warnings: calc.warnings };
}

export type BillInputs = {
  dogs: Pick<Dog, "id" | "name">[];
  rates: Rate[];
  dayRecords: DayBoarding[];
  /** Raw stay rows, before staysForBilling. */
  stays: StayRow[];
  advanceAvailable: number;
};

/** Everything a bill for this parent and month is calculated from. */
export async function loadBillInputs(
  parentId: string,
  month: string,
  dogs: Pick<Dog, "id" | "name">[],
): Promise<({ ok: true } & BillInputs) | { ok: false; reason: string }> {
  const dogIds = dogs.map((d) => d.id);
  const [ratesRes, daysRes, staysRes, advRes, otherBillsRes] = await Promise.all([
    Promise.all([
      supabase.from("dog_rates").select("*").in("dog_id", dogIds),
      supabase.from("rates").select("*").in("dog_id", dogIds),
    ]).then(([history, legacy]) => ({
      data: pricingRows((history.data ?? []) as DogRate[], (legacy.data ?? []) as Rate[]),
      error: history.error ?? legacy.error,
    })),
    supabase
      .from("day_boarding")
      .select("*")
      .in("dog_id", dogIds)
      .eq("imported", false)
      .gte("date", firstDayOfMonth(month))
      .lte("date", lastDayOfMonth(month)),
    supabase.from("stays").select("*").in("dog_id", dogIds).neq("status", "cancelled"),
    supabase.from("advances").select("amount").eq("parent_id", parentId),
    supabase
      .from("bills")
      .select("id, advance_applied")
      .eq("parent_id", parentId)
      .neq("month", month),
  ]);
  const firstError =
    ratesRes.error ?? daysRes.error ?? staysRes.error ?? advRes.error ?? otherBillsRes.error;
  if (firstError) return { ok: false, reason: firstError.message };

  // Advance still available = all advances received minus what other bills have already used.
  const received = ((advRes.data ?? []) as Pick<Advance, "amount">[]).reduce(
    (s, a) => s + Number(a.amount),
    0,
  );
  const usedElsewhere = ((otherBillsRes.data ?? []) as Pick<Bill, "advance_applied">[]).reduce(
    (s, b) => s + Number(b.advance_applied),
    0,
  );
  return {
    ok: true,
    dogs,
    rates: ((ratesRes.data ?? []) as Rate[]).map(numericRate),
    dayRecords: (daysRes.data ?? []) as DayBoarding[],
    stays: (staysRes.data ?? []) as StayRow[],
    advanceAvailable: Math.max(0, received - usedElsewhere),
  };
}

/** The bill these inputs give. Used to save the bill and to preview edits before saving. */
export function billFromInputs(month: string, inputs: BillInputs) {
  return calculateBill({
    month,
    dogs: inputs.dogs,
    rates: inputs.rates,
    dayRecords: inputs.dayRecords.map((d) => ({
      ...d,
      rate_override: d.rate_override == null ? null : Number(d.rate_override),
    })),
    stays: staysForBilling(inputs.stays),
    advanceAvailable: inputs.advanceAvailable,
  });
}

const REVIEW_FIELDS = ["review_status", "finalized_at"] as const;

/**
 * Saves a bill. If the database doesn't have the date-check columns yet (migration 0009 not run),
 * the bill is saved without them so charges still update, instead of the whole save failing.
 */
async function saveBill(
  row: Record<string, unknown>,
): Promise<
  | { ok: true; bill: Bill; reviewColumns: boolean; draftMissing?: boolean }
  | { ok: false; reason: string }
> {
  const upsert = (r: Record<string, unknown>) =>
    supabase
      .from("bills")
      .upsert(r as never, { onConflict: "parent_id,month" })
      .select("*")
      .single();
  let first = await upsert(row);
  if (
    first.error &&
    row["review_status"] === "draft" &&
    isMissingDraftStatus(first.error.message)
  ) {
    // Migration 0014 not run yet: the database doesn't know drafts, so fall back to the old flow.
    first = await upsert({ ...row, review_status: "awaiting_client" });
    if (!first.error) {
      await notifyDateCheck(first.data as Bill, false);
      return { ok: true, bill: first.data as Bill, reviewColumns: true, draftMissing: true };
    }
  }
  if (!first.error) return { ok: true, bill: first.data as Bill, reviewColumns: true };
  if (!isMissingReviewColumn(first.error.message))
    return { ok: false, reason: first.error.message };
  const legacy = { ...row };
  for (const f of REVIEW_FIELDS) delete legacy[f];
  const second = await upsert(legacy);
  if (second.error) return { ok: false, reason: second.error.message };
  return { ok: true, bill: second.data as Bill, reviewColumns: false };
}

/** True when the database rejects "draft" because migration 0014 hasn't run. */
export function isMissingDraftStatus(message: string): boolean {
  return /review_status/i.test(message) && /check/i.test(message);
}

/** Tells the client their bill is ready for them to check the dates. */
async function notifyDateCheck(bill: Bill, updated: boolean) {
  await supabase.from("notifications").insert({
    user_id: bill.parent_id,
    title: updated
      ? `Your ${formatMonth(bill.month)} bill was updated: please check the dates`
      : `Your bill for ${formatMonth(bill.month)} is ready: please check the dates`,
    body: `Total: ₹${Math.round(Number(bill.total)).toLocaleString("en-IN")}. Confirm the boarding dates or ask for changes, then pay.`,
    link: `/bills/${bill.id}`,
  });
}

/** Admin sends a draft bill to the client to check the dates. */
export async function sendBillToClient(
  bill: Bill,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  const { data, error } = await supabase
    .from("bills")
    .update({ review_status: "awaiting_client", finalized_at: null })
    .eq("id", bill.id)
    .eq("review_status", "draft")
    .select("*")
    .maybeSingle();
  if (error) return { ok: false, reason: error.message };
  if (!data) return { ok: false, reason: "This bill isn't a draft any more. Refresh the page." };
  await notifyDateCheck(data as Bill, false);
  return { ok: true };
}

/** Admin takes a bill back to edit it before the client has answered. */
export async function takeBillBack(
  bill: Bill,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  const { data, error } = await supabase
    .from("bills")
    .update({ review_status: "draft" })
    .eq("id", bill.id)
    .eq("review_status", "awaiting_client")
    .select("id")
    .maybeSingle();
  if (error) {
    return {
      ok: false,
      reason: isMissingDraftStatus(error.message)
        ? "Draft bills aren't switched on in the database yet. Ask Lovable to run the migration 0014_bill_drafts.sql."
        : error.message,
    };
  }
  if (!data) return { ok: false, reason: "The client has already answered. Refresh the page." };
  return { ok: true };
}

/** True for the database error about a date-check column that doesn't exist yet. */
export function isMissingReviewColumn(message: string): boolean {
  return REVIEW_FIELDS.some((f) => message.includes(f)) && /column|schema cache/i.test(message);
}

/**
 * Stays that belong on a bill. Stays booked in the app are priced from rates (or their special
 * rate). Stays imported from the spreadsheet are billed only while still unpaid there, at the
 * spreadsheet amount spread evenly over their nights so month-crossing stays split correctly.
 */
export function staysForBilling(rows: StayRow[]): Stay[] {
  const out: Stay[] = [];
  for (const row of rows) {
    const s = { ...row, extra_charges: normalizeExtras(row.extra_charges) };
    if (s.status === "cancelled") continue;
    if (!s.imported) {
      out.push({
        ...s,
        night_rate_override: s.night_rate_override == null ? null : Number(s.night_rate_override),
      });
      continue;
    }
    if (s.imported_paid || s.imported_amount == null) continue;
    const nights = stayNights(s);
    const amount = Number(s.imported_amount);
    out.push({
      ...s,
      imported: true,
      night_rate_override: nights === 0 ? amount : amount / nights,
    });
  }
  return out;
}

/** Months whose nights a stay touches. */
export function monthsOfStay(stay: StayRow): string[] {
  const { start, end } = stayDates(stay);
  if (start === end) return [monthOf(start)];
  return [...new Set(eachDate(start, addDays(end, -1)).map(monthOf))];
}

/**
 * After a home-boarding stay ends: bill the months it covers for parents who had no day boarding
 * in that month (day boarders are billed when the last day of the month is marked). A bill that
 * already exists for a day boarder's month is refreshed so it picks up the actual dates.
 */
export async function billAfterStayEnds(
  stay: StayRow,
  parentId: string,
): Promise<GenerateResult[]> {
  const { data: dogs } = await supabase.from("dogs").select("id").eq("owner_id", parentId);
  const dogIds = ((dogs ?? []) as { id: string }[]).map((d) => d.id);
  const results: GenerateResult[] = [];
  for (const month of monthsOfStay(stay)) {
    const { count } = await supabase
      .from("day_boarding")
      .select("id", { count: "exact", head: true })
      .in("dog_id", dogIds)
      .gte("date", firstDayOfMonth(month))
      .lte("date", lastDayOfMonth(month));
    if ((count ?? 0) === 0) results.push(await generateBill(parentId, month));
    else results.push(...(await rebillMonths(parentId, [month])));
  }
  return results;
}

/**
 * After a stay is edited or deleted: refresh the bills already made for these months.
 * Paid bills are left alone; months with no bill yet are not billed early.
 */
export async function rebillMonths(parentId: string, months: string[]): Promise<GenerateResult[]> {
  const unique = [...new Set(months)];
  if (unique.length === 0) return [];
  const { data, error } = await supabase
    .from("bills")
    .select("month, status")
    .eq("parent_id", parentId)
    .in("month", unique);
  if (error) return [{ ok: false, reason: error.message }];
  const results: GenerateResult[] = [];
  for (const b of (data ?? []) as Pick<Bill, "month" | "status">[]) {
    results.push(await generateBill(parentId, b.month));
  }
  return results;
}

function numericRate(r: Rate): Rate {
  const n = (v: number | null) => (v == null ? null : Number(v));
  return {
    ...r,
    day_rate: n(r.day_rate),
    night_rate: n(r.night_rate),
    same_day_rate: n(r.same_day_rate),
  };
}

/**
 * Month-end: creates or refreshes the bill of every parent whose dog came for day boarding
 * in `month`. Returns how many bills have charges, plus any warnings.
 */
export async function closeMonth(
  month: string,
): Promise<{ made: number; warnings: string[]; error?: string }> {
  const { data, error } = await supabase
    .from("day_boarding")
    .select("dog_id, dogs!inner(owner_id)")
    .eq("status", "present")
    .gte("date", firstDayOfMonth(month))
    .lte("date", lastDayOfMonth(month));
  if (error) return { made: 0, warnings: [], error: error.message };
  const parents = new Set<string>();
  for (const row of (data ?? []) as unknown as { dogs: { owner_id: string | null } }[]) {
    if (row.dogs?.owner_id) parents.add(row.dogs.owner_id);
  }
  let made = 0;
  const warnings: string[] = [];
  for (const pid of parents) {
    const res = await generateBill(pid, month);
    if (res.ok) {
      made += 1;
      warnings.push(...res.warnings);
    } else warnings.push(res.reason);
  }
  return { made, warnings };
}
