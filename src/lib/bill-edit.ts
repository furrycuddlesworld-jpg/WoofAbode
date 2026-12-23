// Editing the dates and amounts behind a bill before recalculating it (admin "Recalculate").
// Pure functions: they turn the admin's edits into new stay / day-boarding rows, so the dialog
// can preview the bill and then save exactly the rows it previewed.

import { normalizeExtras, stayDates, stayNights } from "./billing";
import { addDays, eachDate, firstDayOfMonth, lastDayOfMonth, monthOf } from "./dates";
import type { DayBoarding, StayRow } from "./types";

const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;

/** A stay as edited in the dialog. rate is per night (per visit for a same-day stay); "" = normal rate. */
export type StayEdit = {
  id: string;
  start: string;
  end: string;
  rate: string;
  remove: boolean;
  /** Extra charges such as early entry or late exit. amount is as typed. */
  extras: { label: string; amount: string }[];
};

/** One dog's day boarding in the bill month as edited. rate "" = normal rate. */
export type DayEdit = {
  dog_id: string;
  dates: string[];
  rate: string;
  /** False while the admin hasn't touched the rate, so existing per-day special rates stay. */
  rateChanged: boolean;
};

/** Moves a timestamp to another India date, keeping its India time of day. */
export function moveToDate(timestamp: string, date: string): string {
  const time = new Date(new Date(timestamp).getTime() + IST_OFFSET_MS).toISOString().slice(11, 19);
  return new Date(`${date}T${time}+05:30`).toISOString();
}

/** The rate shown for a stay: its special rate, or the imported spreadsheet price per night. */
function currentRate(stay: StayRow): string {
  if (stay.imported) {
    if (stay.imported_amount == null) return "";
    const nights = stayNights(stay);
    const perNight =
      nights === 0 ? Number(stay.imported_amount) : Number(stay.imported_amount) / nights;
    return String(Math.round(perNight * 100) / 100);
  }
  return stay.night_rate_override == null ? "" : String(Number(stay.night_rate_override));
}

export function stayEditFrom(stay: StayRow): StayEdit {
  const { start, end } = stayDates(stay);
  return {
    id: stay.id,
    start,
    end,
    rate: currentRate(stay),
    remove: false,
    extras: normalizeExtras(stay.extra_charges).map((e) => ({
      label: e.label,
      amount: String(e.amount),
    })),
  };
}

export type StayPatch = Partial<
  Pick<
    StayRow,
    | "status"
    | "planned_start"
    | "planned_end"
    | "actual_start"
    | "actual_end"
    | "night_rate_override"
    | "override_reason"
    | "imported_amount"
  >
> & {
  extra_charges?: NonNullable<StayRow["extra_charges"]>;
};

/** Database fields to change for this edit, or null when nothing changed. */
export function stayPatch(stay: StayRow, edit: StayEdit): StayPatch | null {
  if (edit.remove) return { status: "cancelled" };
  const before = stayEditFrom(stay);
  const patch: StayPatch = {};
  if (edit.start !== before.start) {
    if (stay.actual_start) patch.actual_start = moveToDate(stay.actual_start, edit.start);
    else patch.planned_start = edit.start;
  }
  if (edit.end !== before.end) {
    if (stay.actual_end) patch.actual_end = moveToDate(stay.actual_end, edit.end);
    else patch.planned_end = edit.end;
  }
  const datesChanged = Object.keys(patch).length > 0;
  if (edit.rate !== before.rate || (stay.imported && datesChanged)) {
    const rate = edit.rate.trim() === "" ? null : Number(edit.rate);
    if (stay.imported) {
      const nights = Math.max(0, eachDate(edit.start, edit.end).length - 1);
      patch.imported_amount = rate == null ? null : rate * Math.max(1, nights);
    } else {
      patch.night_rate_override = rate;
      if (rate != null && !stay.override_reason) patch.override_reason = "Changed on the bill";
      if (rate == null) patch.override_reason = null;
    }
  }
  const extras = extrasFromEdit(edit);
  if (JSON.stringify(extras) !== JSON.stringify(normalizeExtras(stay.extra_charges))) {
    patch.extra_charges = extras;
  }
  return Object.keys(patch).length ? patch : null;
}

/** The extra charges to save; rows with no amount are dropped. */
export function extrasFromEdit(edit: StayEdit) {
  return normalizeExtras(
    edit.extras
      .filter((e) => e.amount.trim() !== "")
      .map((e) => ({ label: e.label.trim() || "Extra charge", amount: Number(e.amount) })),
  );
}

/** The stay row after the edit (for the preview). Removed stays come back as cancelled. */
export function applyStayEdit(stay: StayRow, edit: StayEdit): StayRow {
  const patch = stayPatch(stay, edit);
  return patch ? ({ ...stay, ...patch } as StayRow) : stay;
}

/** Problem with an edit, shown before saving. */
export function stayEditError(edit: StayEdit): string | null {
  if (edit.remove) return null;
  if (!edit.start || !edit.end) return "Fill in both dates.";
  if (edit.end < edit.start) return "The end date is before the start date.";
  if (edit.rate.trim() !== "" && !(Number(edit.rate) >= 0)) return "The rate must be a number.";
  if (edit.extras.some((e) => e.amount.trim() !== "" && !(Number(e.amount) > 0)))
    return "An extra charge must be an amount above 0.";
  return null;
}

/** Stays that have a night (or a same-day visit) in `month`. */
export function staysInMonth(stays: StayRow[], month: string): StayRow[] {
  return stays.filter((s) => {
    if (s.status === "cancelled") return false;
    const { start, end } = stayDates(s);
    if (end < start) return monthOf(start) === month;
    if (start === end) return monthOf(start) === month;
    return start <= lastDayOfMonth(month) && addDays(end, -1) >= firstDayOfMonth(month);
  });
}

/** Day-boarding edits per dog, from the month's present days. */
export function dayEditsFrom(dogIds: string[], records: DayBoarding[]): DayEdit[] {
  return dogIds.map((dog_id) => {
    const present = records.filter((r) => r.dog_id === dog_id && r.status === "present");
    const overrides = new Set(
      present.map((r) => (r.rate_override == null ? "" : String(Number(r.rate_override)))),
    );
    return {
      dog_id,
      dates: present.map((r) => r.date).sort(),
      rate: overrides.size === 1 ? ([...overrides][0] ?? "") : "",
      rateChanged: false,
    };
  });
}

/** The month's day-boarding rows after the edits (for the preview and for saving). */
export function applyDayEdits(records: DayBoarding[], edits: DayEdit[]): DayBoarding[] {
  const out: DayBoarding[] = [];
  const edited = new Map(edits.map((e) => [e.dog_id, e]));
  for (const r of records) {
    const e = edited.get(r.dog_id);
    if (!e) {
      out.push(r);
      continue;
    }
    // Days not marked present (booked/absent) are kept unless the admin added them as present.
    if (r.status !== "present" && !e.dates.includes(r.date)) {
      out.push(r);
      continue;
    }
    if (!e.dates.includes(r.date)) continue;
    out.push({
      ...r,
      status: "present",
      ...(e.rateChanged ? dayRate(e.rate) : {}),
    });
  }
  for (const e of edits) {
    for (const date of e.dates) {
      if (out.some((r) => r.dog_id === e.dog_id && r.date === date)) continue;
      out.push({
        id: `new-${e.dog_id}-${date}`,
        dog_id: e.dog_id,
        date,
        status: "present",
        imported: false,
        marked_at: null,
        rate_override: null,
        override_reason: null,
        ...(e.rate.trim() !== "" ? dayRate(e.rate) : {}),
      });
    }
  }
  return out;
}

function dayRate(rate: string) {
  const r = rate.trim() === "" ? null : Number(rate);
  return { rate_override: r, override_reason: r == null ? null : "Changed on the bill" };
}

export function dayEditError(edit: DayEdit, month: string): string | null {
  if (edit.dates.some((d) => monthOf(d) !== month))
    return "Day boarding dates must be in the bill's month.";
  if (edit.rate.trim() !== "" && !(Number(edit.rate) >= 0)) return "The day rate must be a number.";
  return null;
}
