import { useQuery } from "@tanstack/react-query";
import { Plus, X } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { toast } from "sonner";

import { Field, Loading } from "@/components/app/Common";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { supabase } from "@/integrations/supabase/client";
import {
  applyDayEdits,
  applyStayEdit,
  dayEditError,
  dayEditsFrom,
  stayEditError,
  stayEditFrom,
  stayPatch,
  staysInMonth,
  type DayEdit,
  type StayEdit,
} from "@/lib/bill-edit";
import {
  billFromInputs,
  generateBill,
  loadBillInputs,
  monthsOfStay,
  rebillMonths,
} from "@/lib/bills";
import { firstDayOfMonth, formatDate, formatINR, formatMonth, lastDayOfMonth } from "@/lib/dates";
import type { Bill, Dog } from "@/lib/types";

/**
 * Admin "Recalculate": shows the stays and day-boarding days behind the bill so the dates and
 * rates can be corrected, previews the new total, then saves the changes and regenerates the bill.
 */
export function RecalculateBill({
  bill,
  open,
  onOpenChange,
  onDone,
}: {
  bill: Bill;
  open: boolean;
  onOpenChange: (v: boolean) => void;
  onDone: () => void;
}) {
  const { data, isLoading, error } = useQuery({
    queryKey: ["bill-inputs", bill.id],
    enabled: open,
    staleTime: 0,
    gcTime: 0,
    queryFn: async () => {
      const { data: dogs, error: dogsErr } = await supabase
        .from("dogs")
        .select("id, name")
        .eq("owner_id", bill.parent_id);
      if (dogsErr) throw new Error(dogsErr.message);
      const res = await loadBillInputs(
        bill.parent_id,
        bill.month,
        (dogs ?? []) as Pick<Dog, "id" | "name">[],
      );
      if (!res.ok) throw new Error(res.reason);
      return res;
    },
  });

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>Check dates and amounts</DialogTitle>
          <DialogDescription>
            Correct anything that's wrong for {formatMonth(bill.month)}, then recalculate. Leave a
            rate empty to use the dog's normal rate.
          </DialogDescription>
        </DialogHeader>
        {isLoading ? <Loading /> : null}
        {error ? <p className="text-sm text-destructive">{(error as Error).message}</p> : null}
        {data ? (
          <EditForm
            key={data.stays.map((s) => s.id).join()}
            bill={bill}
            inputs={data}
            onSaved={() => {
              onOpenChange(false);
              onDone();
            }}
          />
        ) : null}
      </DialogContent>
    </Dialog>
  );
}

type Inputs = Extract<Awaited<ReturnType<typeof loadBillInputs>>, { ok: true }>;

function EditForm({ bill, inputs, onSaved }: { bill: Bill; inputs: Inputs; onSaved: () => void }) {
  const dogName = new Map(inputs.dogs.map((d) => [d.id, d.name]));
  const monthStays = useMemo(() => staysInMonth(inputs.stays, bill.month), [inputs, bill.month]);
  const [stayEdits, setStayEdits] = useState<StayEdit[]>(() => monthStays.map(stayEditFrom));
  const [dayEdits, setDayEdits] = useState<DayEdit[]>(() =>
    dayEditsFrom(
      inputs.dogs.map((d) => d.id),
      inputs.dayRecords,
    ),
  );
  const [finalize, setFinalize] = useState(false);
  const [busy, setBusy] = useState(false);

  const editedStays = inputs.stays.map((s) => {
    const e = stayEdits.find((x) => x.id === s.id);
    return e ? applyStayEdit(s, e) : s;
  });
  const editedDays = applyDayEdits(inputs.dayRecords, dayEdits);
  const errors = [
    ...stayEdits.map(stayEditError),
    ...dayEdits.map((e) => dayEditError(e, bill.month)),
  ].filter(Boolean) as string[];
  const preview = errors.length
    ? null
    : billFromInputs(bill.month, { ...inputs, stays: editedStays, dayRecords: editedDays });

  const amountFor = (stayId: string) =>
    preview?.lines.filter((l) => l.stay_id === stayId).reduce((s, l) => s + l.amount, 0) ?? 0;
  const dayAmountFor = (dogId: string) =>
    preview?.lines
      .filter((l) => l.dog_id === dogId && l.kind === "day")
      .reduce((s, l) => s + l.amount, 0) ?? 0;

  const updateStay = (id: string, patch: Partial<StayEdit>) =>
    setStayEdits((all) => all.map((e) => (e.id === id ? { ...e, ...patch } : e)));
  const updateDays = (dogId: string, patch: Partial<DayEdit>) =>
    setDayEdits((all) => all.map((e) => (e.dog_id === dogId ? { ...e, ...patch } : e)));

  async function save() {
    if (errors.length) return void toast.error(errors[0]);
    setBusy(true);
    try {
      const otherMonths: string[] = [];
      for (const stay of monthStays) {
        const edit = stayEdits.find((e) => e.id === stay.id);
        const patch = edit ? stayPatch(stay, edit) : null;
        if (!patch) continue;
        const { error } = await supabase.from("stays").update(patch).eq("id", stay.id);
        if (error) {
          return void toast.error(
            error.message.includes("extra_charges")
              ? "Extra charges aren't switched on in the database yet. Ask Lovable to run the migration 0012_stay_extra_charges.sql."
              : error.message,
          );
        }
        otherMonths.push(...monthsOfStay(stay), ...monthsOfStay(applyStayEdit(stay, edit!)));
      }

      for (const edit of dayEdits) {
        const before = inputs.dayRecords.filter((r) => r.dog_id === edit.dog_id);
        const after = editedDays.filter((r) => r.dog_id === edit.dog_id);
        const removed = before
          .filter((r) => !after.some((a) => a.date === r.date))
          .map((r) => r.date);
        if (removed.length) {
          const { error } = await supabase
            .from("day_boarding")
            .delete()
            .eq("dog_id", edit.dog_id)
            .in("date", removed);
          if (error) return void toast.error(error.message);
        }
        const changed = after.filter((a) => {
          const b = before.find((r) => r.date === a.date);
          return (
            !b ||
            b.status !== a.status ||
            Number(b.rate_override ?? -1) !== Number(a.rate_override ?? -1)
          );
        });
        if (changed.length) {
          const { error } = await supabase.from("day_boarding").upsert(
            changed.map((a) => ({
              dog_id: a.dog_id,
              date: a.date,
              status: a.status,
              rate_override: a.rate_override ?? null,
              override_reason: a.override_reason ?? null,
              marked_at: a.marked_at ?? new Date().toISOString(),
            })),
            { onConflict: "dog_id,date" },
          );
          if (error) return void toast.error(error.message);
        }
      }

      // A changed stay can also move nights in or out of other months' bills.
      const others = [...new Set(otherMonths)].filter((m) => m !== bill.month);
      for (const r of await rebillMonths(bill.parent_id, others)) {
        if (r.ok) toast.success(`${formatMonth(r.bill.month)} bill updated too`);
        else toast.warning(r.reason);
      }

      const res = await generateBill(bill.parent_id, bill.month, { finalize });
      if (!res.ok) return void toast.error(res.reason);
      res.warnings.forEach((w) => toast.warning(w));
      toast.success(finalize ? "Final bill made" : "Bill recalculated");
      onSaved();
    } finally {
      setBusy(false);
    }
  }

  const reviewOpen = (bill.review_status ?? "final") !== "final";

  return (
    <div className="space-y-5">
      {monthStays.length > 0 ? (
        <section className="space-y-3">
          <h3 className="font-semibold">Home boarding</h3>
          {monthStays.map((stay) => {
            const e = stayEdits.find((x) => x.id === stay.id)!;
            const sameDay = e.start === e.end;
            return (
              <div
                key={stay.id}
                className={`space-y-2 rounded-xl border p-3 ${e.remove ? "opacity-60" : ""}`}
              >
                <div className="flex items-center justify-between gap-2 text-sm">
                  <span className="font-medium">{dogName.get(stay.dog_id)}</span>
                  <span className="tabular-nums">
                    {e.remove ? "Removed" : `${formatINR(amountFor(stay.id))} on this bill`}
                  </span>
                </div>
                <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
                  <Field label="From">
                    <Input
                      type="date"
                      aria-label={`${dogName.get(stay.dog_id)} stay from`}
                      value={e.start}
                      disabled={e.remove}
                      onChange={(ev) => updateStay(stay.id, { start: ev.target.value })}
                    />
                  </Field>
                  <Field label="To">
                    <Input
                      type="date"
                      aria-label={`${dogName.get(stay.dog_id)} stay to`}
                      min={e.start}
                      value={e.end}
                      disabled={e.remove}
                      onChange={(ev) => updateStay(stay.id, { end: ev.target.value })}
                    />
                  </Field>
                  <Field label={sameDay ? "Rate for the day (₹)" : "Rate per night (₹)"}>
                    <Input
                      type="number"
                      min="0"
                      step="0.01"
                      aria-label={`${dogName.get(stay.dog_id)} stay rate`}
                      placeholder="Normal rate"
                      value={e.rate}
                      disabled={e.remove}
                      onChange={(ev) => updateStay(stay.id, { rate: ev.target.value })}
                    />
                  </Field>
                </div>
                {e.remove ? null : (
                  <ExtraCharges
                    dogName={dogName.get(stay.dog_id) ?? ""}
                    extras={e.extras}
                    onChange={(extras) => updateStay(stay.id, { extras })}
                  />
                )}
                <label className="flex items-center gap-2 text-sm text-muted-foreground">
                  <Checkbox
                    checked={e.remove}
                    onCheckedChange={(v) => updateStay(stay.id, { remove: v === true })}
                  />
                  Remove this stay (wrong or duplicate entry)
                </label>
              </div>
            );
          })}
        </section>
      ) : null}

      {dayEdits
        .filter(
          (e) =>
            e.dates.length > 0 ||
            inputs.dayRecords.some((r) => r.dog_id === e.dog_id && r.status === "present"),
        )
        .map((e) => (
          <DayBoardingEditor
            key={e.dog_id}
            name={dogName.get(e.dog_id) ?? ""}
            month={bill.month}
            edit={e}
            amount={dayAmountFor(e.dog_id)}
            onChange={(patch) => updateDays(e.dog_id, patch)}
          />
        ))}

      <AddDayBoarding
        dogs={inputs.dogs.filter((d) => !dayEdits.find((e) => e.dog_id === d.id)?.dates.length)}
        month={bill.month}
        onAdd={(dogId, date) => updateDays(dogId, { dates: [date] })}
      />

      {errors.length ? <p className="text-sm text-destructive">{errors[0]}</p> : null}

      {preview ? (
        <div className="space-y-1 rounded-xl bg-muted p-3 text-sm">
          <div className="flex justify-between">
            <span>Now</span>
            <span className="tabular-nums">{formatINR(Number(bill.total))}</span>
          </div>
          <div className="flex justify-between font-semibold">
            <span>New total</span>
            <span className="tabular-nums">{formatINR(preview.total)}</span>
          </div>
          {preview.advance_applied > 0 ? (
            <div className="text-xs text-muted-foreground">
              After {formatINR(preview.advance_applied)} advance.
            </div>
          ) : null}
          {preview.missingRateDogs.length ? (
            <div className="text-xs text-destructive">
              {preview.missingRateDogs.map((n) => `Set a rate for ${n} first.`).join(" ")}
            </div>
          ) : null}
        </div>
      ) : null}

      {reviewOpen ? (
        <label className="flex items-center gap-2 text-sm">
          <Checkbox checked={finalize} onCheckedChange={(v) => setFinalize(v === true)} />
          Make it the final bill now (the client can pay without checking the dates)
        </label>
      ) : null}

      <Button className="w-full" disabled={busy || errors.length > 0} onClick={save}>
        {busy ? "Saving…" : "Save and recalculate"}
      </Button>
    </div>
  );
}

const EXTRA_SUGGESTIONS = ["Early entry", "Late exit"];

function ExtraCharges({
  dogName,
  extras,
  onChange,
}: {
  dogName: string;
  extras: StayEdit["extras"];
  onChange: (extras: StayEdit["extras"]) => void;
}) {
  const set = (i: number, patch: Partial<StayEdit["extras"][number]>) =>
    onChange(extras.map((x, j) => (j === i ? { ...x, ...patch } : x)));
  return (
    <div className="space-y-2">
      {extras.map((x, i) => (
        <div key={i} className="grid grid-cols-[1fr_7rem_auto] items-end gap-2">
          <Field label={i === 0 ? "Extra charge for" : ""}>
            <Input
              aria-label={`${dogName} extra charge for`}
              list="extra-charge-suggestions"
              placeholder="e.g. Early entry"
              value={x.label}
              onChange={(ev) => set(i, { label: ev.target.value })}
            />
          </Field>
          <Field label={i === 0 ? "Amount (₹)" : ""}>
            <Input
              type="number"
              min="1"
              step="0.01"
              aria-label={`${dogName} extra charge amount`}
              value={x.amount}
              onChange={(ev) => set(i, { amount: ev.target.value })}
            />
          </Field>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            aria-label="Remove extra charge"
            onClick={() => onChange(extras.filter((_, j) => j !== i))}
          >
            <X className="size-4" />
          </Button>
        </div>
      ))}
      <datalist id="extra-charge-suggestions">
        {EXTRA_SUGGESTIONS.map((s) => (
          <option key={s} value={s} />
        ))}
      </datalist>
      <Button
        type="button"
        variant="outline"
        size="sm"
        onClick={() =>
          onChange([
            ...extras,
            { label: extras.length === 0 ? "Early entry" : "Late exit", amount: "" },
          ])
        }
      >
        <Plus className="size-4" /> Add extra charge (early entry, late exit…)
      </Button>
    </div>
  );
}

function DayBoardingEditor({
  name,
  month,
  edit,
  amount,
  onChange,
}: {
  name: string;
  month: string;
  edit: DayEdit;
  amount: number;
  onChange: (patch: Partial<DayEdit>) => void;
}) {
  const [adding, setAdding] = useState("");
  useEffect(() => setAdding(""), [edit.dates.length]);
  const add = () => {
    if (!adding || edit.dates.includes(adding)) return;
    onChange({ dates: [...edit.dates, adding].sort() });
  };
  return (
    <section className="space-y-2 rounded-xl border p-3">
      <div className="flex items-center justify-between gap-2 text-sm">
        <span className="font-medium">{name}: day boarding</span>
        <span className="tabular-nums">
          {edit.dates.length} day{edit.dates.length === 1 ? "" : "s"} · {formatINR(amount)}
        </span>
      </div>
      <div className="flex flex-wrap gap-1">
        {edit.dates.map((d) => (
          <span
            key={d}
            className="inline-flex items-center gap-1 rounded-full bg-muted px-2 py-0.5 text-xs"
          >
            {formatDate(d)}
            <button
              type="button"
              aria-label={`Remove ${formatDate(d)}`}
              className="text-muted-foreground hover:text-destructive"
              onClick={() => onChange({ dates: edit.dates.filter((x) => x !== d) })}
            >
              <X className="size-3" />
            </button>
          </span>
        ))}
        {edit.dates.length === 0 ? (
          <span className="text-xs text-muted-foreground">No days.</span>
        ) : null}
      </div>
      <div className="grid grid-cols-2 items-end gap-2 sm:grid-cols-3">
        <Field label="Add a day">
          <Input
            type="date"
            aria-label={`Add a day for ${name}`}
            min={firstDayOfMonth(month)}
            max={lastDayOfMonth(month)}
            value={adding}
            onChange={(e) => setAdding(e.target.value)}
          />
        </Field>
        <Button type="button" variant="outline" onClick={add} disabled={!adding}>
          <Plus className="size-4" /> Add
        </Button>
        <Field label="Rate per day (₹)">
          <Input
            type="number"
            min="0"
            step="0.01"
            aria-label={`${name} day rate`}
            placeholder="Normal rate"
            value={edit.rate}
            onChange={(e) => onChange({ rate: e.target.value, rateChanged: true })}
          />
        </Field>
      </div>
    </section>
  );
}

function AddDayBoarding({
  dogs,
  month,
  onAdd,
}: {
  dogs: Pick<Dog, "id" | "name">[];
  month: string;
  onAdd: (dogId: string, date: string) => void;
}) {
  const [dogId, setDogId] = useState(dogs[0]?.id ?? "");
  const [date, setDate] = useState("");
  if (dogs.length === 0) return null;
  return (
    <details className="text-sm">
      <summary className="cursor-pointer text-muted-foreground">Add day boarding days</summary>
      <div className="mt-2 grid grid-cols-2 items-end gap-2 sm:grid-cols-3">
        {dogs.length > 1 ? (
          <Field label="Dog">
            <select
              className="h-9 w-full rounded-md border bg-background px-2"
              value={dogId}
              onChange={(e) => setDogId(e.target.value)}
            >
              {dogs.map((d) => (
                <option key={d.id} value={d.id}>
                  {d.name}
                </option>
              ))}
            </select>
          </Field>
        ) : null}
        <Field label="Day">
          <Input
            type="date"
            min={firstDayOfMonth(month)}
            max={lastDayOfMonth(month)}
            value={date}
            onChange={(e) => setDate(e.target.value)}
          />
        </Field>
        <Button
          type="button"
          variant="outline"
          disabled={!date || !dogId}
          onClick={() => onAdd(dogId || (dogs[0]?.id ?? ""), date)}
        >
          <Plus className="size-4" /> Add
        </Button>
      </div>
    </details>
  );
}
