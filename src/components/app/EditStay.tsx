import { useQueryClient } from "@tanstack/react-query";
import { Trash2 } from "lucide-react";
import { useState, type FormEvent } from "react";
import { toast } from "sonner";

import { Field } from "@/components/app/Common";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { supabase } from "@/integrations/supabase/client";
import { monthsOfStay, rebillMonths, type GenerateResult } from "@/lib/bills";
import { formatMonth } from "@/lib/dates";
import type { StayRow } from "@/lib/types";

function reportBills(results: GenerateResult[]) {
  for (const r of results) {
    if (r.ok) {
      r.warnings.forEach((w) => toast.warning(w));
      toast.success(`${formatMonth(r.bill.month)} bill updated`);
    } else toast.warning(r.reason);
  }
}

/**
 * Edit tentative dates, or the actual start/end once a stay has started. Bills already made for
 * the months the stay covers (before or after the change) are refreshed, unless paid.
 */
export function EditStay({
  stay,
  parentId,
  open,
  onOpenChange,
}: {
  stay: StayRow;
  parentId: string | null | undefined;
  open: boolean;
  onOpenChange: (v: boolean) => void;
}) {
  const queryClient = useQueryClient();
  const toLocal = (ts: string | null) => {
    if (!ts) return "";
    const d = new Date(ts);
    const pad = (n: number) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
  };
  const [plannedStart, setPlannedStart] = useState(stay.planned_start);
  const [plannedEnd, setPlannedEnd] = useState(stay.planned_end);
  const [actualStart, setActualStart] = useState(toLocal(stay.actual_start));
  const [actualEnd, setActualEnd] = useState(toLocal(stay.actual_end));
  const [notes, setNotes] = useState(stay.notes ?? "");
  const [override, setOverride] = useState(
    stay.night_rate_override == null ? "" : String(stay.night_rate_override),
  );
  const [reason, setReason] = useState(stay.override_reason ?? "");
  const [importedAmount, setImportedAmount] = useState(
    stay.imported_amount == null ? "" : String(stay.imported_amount),
  );
  const [importedPaid, setImportedPaid] = useState(Boolean(stay.imported_paid));
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [busy, setBusy] = useState(false);

  function refresh() {
    queryClient.invalidateQueries({ queryKey: ["stays"] });
    queryClient.invalidateQueries({ queryKey: ["admin-day"] });
    queryClient.invalidateQueries({ queryKey: ["revenue"] });
    queryClient.invalidateQueries({ queryKey: ["bills"] });
  }

  async function save(e: FormEvent) {
    e.preventDefault();
    if (plannedEnd < plannedStart) return void toast.error("End date is before the start date.");
    if (actualStart && actualEnd && actualEnd < actualStart)
      return void toast.error("Actual end is before the actual start.");
    if (override !== "" && !reason.trim())
      return void toast.error("Add a reason for the special rate.");
    setBusy(true);
    try {
      const { data, error } = await supabase
        .from("stays")
        .update({
          planned_start: plannedStart,
          planned_end: plannedEnd,
          actual_start: actualStart ? new Date(actualStart).toISOString() : null,
          actual_end: actualEnd ? new Date(actualEnd).toISOString() : null,
          notes: notes || null,
          night_rate_override: override === "" ? null : Number(override),
          override_reason: reason || null,
          ...(stay.imported
            ? {
                imported_amount: importedAmount === "" ? null : Number(importedAmount),
                imported_paid: importedPaid,
              }
            : {}),
        })
        .eq("id", stay.id)
        .select("*")
        .single();
      if (error) return void toast.error(error.message);
      toast.success("Stay updated");
      onOpenChange(false);
      if (parentId) {
        reportBills(
          await rebillMonths(parentId, [...monthsOfStay(stay), ...monthsOfStay(data as StayRow)]),
        );
      }
      refresh();
    } finally {
      setBusy(false);
    }
  }

  async function remove() {
    setBusy(true);
    try {
      const { error } = await supabase.from("stays").delete().eq("id", stay.id);
      if (error) return void toast.error(error.message);
      toast.success("Stay deleted");
      setConfirmDelete(false);
      onOpenChange(false);
      if (parentId) reportBills(await rebillMonths(parentId, monthsOfStay(stay)));
      refresh();
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <Dialog open={open} onOpenChange={onOpenChange}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Edit stay</DialogTitle>
          </DialogHeader>
          <form onSubmit={save} className="space-y-4">
            <div className="grid grid-cols-2 gap-3">
              <Field label="Special night rate (optional)">
                <Input
                  aria-label="Special night rate"
                  type="number"
                  min="0"
                  step="0.01"
                  value={override}
                  onChange={(e) => setOverride(e.target.value)}
                />
              </Field>
              <Field label="Reason for special rate">
                <Input value={reason} onChange={(e) => setReason(e.target.value)} />
              </Field>
              <Field label="Tentative start">
                <Input
                  type="date"
                  value={plannedStart}
                  onChange={(e) => setPlannedStart(e.target.value)}
                />
              </Field>
              <Field label="Tentative end">
                <Input
                  type="date"
                  min={plannedStart}
                  value={plannedEnd}
                  onChange={(e) => setPlannedEnd(e.target.value)}
                />
              </Field>
              {stay.status !== "scheduled" ? (
                <>
                  <Field label="Actual start">
                    <Input
                      type="datetime-local"
                      value={actualStart}
                      onChange={(e) => setActualStart(e.target.value)}
                    />
                  </Field>
                  <Field label="Actual end">
                    <Input
                      type="datetime-local"
                      value={actualEnd}
                      onChange={(e) => setActualEnd(e.target.value)}
                    />
                  </Field>
                </>
              ) : null}
            </div>
            {stay.imported ? (
              <div className="grid grid-cols-2 items-end gap-3 rounded-xl bg-muted p-3">
                <Field label="Amount charged" hint="Imported history is not billed in the app">
                  <Input
                    aria-label="Amount charged"
                    type="number"
                    min="0"
                    step="0.01"
                    value={importedAmount}
                    onChange={(e) => setImportedAmount(e.target.value)}
                  />
                </Field>
                <label className="flex items-center gap-2 pb-2 text-sm">
                  <Checkbox
                    checked={importedPaid}
                    onCheckedChange={(v) => setImportedPaid(v === true)}
                  />
                  Paid
                </label>
              </div>
            ) : null}
            <Field label="Notes">
              <Textarea rows={2} value={notes} onChange={(e) => setNotes(e.target.value)} />
            </Field>
            {stay.status !== "scheduled" ? (
              <p className="text-xs text-muted-foreground">
                Bills use the actual dates. A bill already made for these months is updated, unless
                it is paid.
              </p>
            ) : null}
            <div className="flex gap-2">
              <Button
                type="button"
                variant="outline"
                className="text-destructive"
                disabled={busy}
                onClick={() => setConfirmDelete(true)}
              >
                <Trash2 className="size-4" /> Delete stay
              </Button>
              <Button type="submit" className="flex-1" disabled={busy}>
                Save
              </Button>
            </div>
          </form>
        </DialogContent>
      </Dialog>
      <AlertDialog open={confirmDelete} onOpenChange={setConfirmDelete}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete this stay?</AlertDialogTitle>
            <AlertDialogDescription>
              It is removed for good. To keep a record of a stay that will not happen, cancel it
              instead. A bill already made for this month is updated, unless it is paid.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Keep</AlertDialogCancel>
            <AlertDialogAction
              disabled={busy}
              onClick={(e) => {
                e.preventDefault();
                void remove();
              }}
            >
              Delete
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
