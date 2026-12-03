// Charges and payment status of a home-boarding stay, for the admin's list of stays.

import { estimateStayAmount, stayDates, type RateRow } from "./billing";
import { addDays, eachDate, monthOf } from "./dates";
import type { Bill, StayRow } from "./types";

export type StayPayment =
  "paid" | "partly_paid" | "unpaid" | "to_confirm" | "not_billed" | "cancelled" | "unknown";

export type StayMoney = {
  /** What the stay costs under the billing rules (estimate until it is completed). */
  amount: number | null;
  estimate: boolean;
  /** What saved bills currently charge for it, when that differs from `amount`. */
  billed: number | null;
  payment: StayPayment;
};

/** Months whose nights a stay touches (same rule as monthsOfStay in bills.ts, kept free of database code). */
function stayMonths(stay: StayRow): string[] {
  const { start, end } = stayDates(stay);
  if (start === end) return [monthOf(start)];
  return [...new Set(eachDate(start, addDays(end, -1)).map(monthOf))];
}

type BillForStay = Pick<Bill, "id" | "month" | "status" | "lines">;

/** Charges and payment status of one stay, from its rates and the bills that include it. */
export function stayMoney(
  stay: StayRow,
  rates: RateRow[],
  bills: BillForStay[],
  billsAwaitingConfirmation: Set<string> = new Set(),
): StayMoney {
  const withStay = bills.filter((b) => b.lines?.some((l) => l.stay_id === stay.id));
  if (stay.imported && (stay.imported_paid || withStay.length === 0)) {
    return {
      amount: stay.imported_amount == null ? null : Number(stay.imported_amount),
      estimate: false,
      billed: null,
      payment: stay.imported_paid
        ? "paid"
        : stay.imported_amount == null
          ? "unknown"
          : "not_billed",
    };
  }
  const amount = stay.imported
    ? Number(stay.imported_amount)
    : estimateStayAmount(
        {
          ...stay,
          night_rate_override:
            stay.night_rate_override == null ? null : Number(stay.night_rate_override),
        },
        rates,
      );
  const estimate = !stay.imported && stay.status !== "completed";
  if (stay.status === "cancelled") return { amount, estimate, billed: null, payment: "cancelled" };

  if (withStay.length === 0) return { amount, estimate, billed: null, payment: "not_billed" };
  const billedSum = withStay.reduce(
    (sum, b) =>
      sum + b.lines.filter((l) => l.stay_id === stay.id).reduce((s, l) => s + Number(l.amount), 0),
    0,
  );
  const allMonthsBilled = stayMonths(stay).every((m) => withStay.some((b) => b.month === m));
  let payment: StayPayment;
  if (withStay.some((b) => b.status !== "paid" && billsAwaitingConfirmation.has(b.id)))
    payment = "to_confirm";
  else if (withStay.every((b) => b.status === "paid"))
    payment = allMonthsBilled ? "paid" : "partly_paid";
  else if (withStay.some((b) => b.status !== "pending")) payment = "partly_paid";
  else payment = "unpaid";
  return {
    amount,
    estimate,
    billed:
      !allMonthsBilled || (amount != null && Math.abs(billedSum - amount) < 0.5) ? null : billedSum,
    payment,
  };
}
