// The date check on a bill: the client confirms the boarding dates or asks for changes, and the
// admin accepts or rejects those changes before making the bill final (payable).

import { useQuery } from "@tanstack/react-query";
import { CalendarCheck, Check, Plus, X } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";

import { Field, Pill } from "@/components/app/Common";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { supabase } from "@/integrations/supabase/client";
import { sendBillToClient, takeBillBack } from "@/lib/bills";
import {
  billedDays,
  billedStayIds,
  decideChange,
  describeChange,
  finalizeBill,
  submitReview,
  type DraftChange,
} from "@/lib/bill-review";
import { stayDates } from "@/lib/billing";
import { daysBetween, firstDayOfMonth, formatDate, lastDayOfMonth, toISTDate } from "@/lib/dates";
import type { Bill, BillDateChange, ReviewStatus, StayRow } from "@/lib/types";

const REVIEW_LABEL: Record<
  ReviewStatus,
  { client: string; admin: string; tone: "amber" | "brown" }
> = {
  draft: { client: "Draft", admin: "Draft, not sent", tone: "amber" },
  awaiting_client: { client: "Check dates", admin: "Waiting for client", tone: "amber" },
  changes_requested: { client: "Changes sent", admin: "Changes to review", tone: "brown" },
  final: { client: "Final", admin: "Final", tone: "brown" },
};

/** Shows where the date check stands on an unpaid bill; nothing for final or paid bills. */
export function ReviewStatusPill({ bill, isAdmin }: { bill: Bill; isAdmin: boolean }) {
  const status = bill.review_status ?? "final";
  if (status === "final" || bill.status === "paid") return null;
  const l = REVIEW_LABEL[status];
  return <Pill tone={l.tone}>{isAdmin ? l.admin : l.client}</Pill>;
}

/** Dogs, stays and requested changes behind a bill. */
export function useBillReview(bill: Bill) {
  return useQuery({
    queryKey: ["bill-review", bill.id, bill.generated_at],
    queryFn: async () => {
      const stayIds = billedStayIds(bill.lines);
      const [dogs, stays, changes] = await Promise.all([
        supabase.from("dogs").select("id, name").eq("owner_id", bill.parent_id).order("name"),
        stayIds.length
          ? supabase.from("stays").select("*").in("id", stayIds)
          : Promise.resolve({ data: [], error: null }),
        supabase.from("bill_date_changes").select("*").eq("bill_id", bill.id).order("created_at"),
      ]);
      const error = dogs.error ?? stays.error ?? changes.error;
      if (error) throw new Error(error.message);
      return {
        dogs: (dogs.data ?? []) as { id: string; name: string }[],
        stays: (stays.data ?? []) as StayRow[],
        changes: (changes.data ?? []) as BillDateChange[],
      };
    },
  });
}

const shortDate = (d: string) => {
  const [, m, day] = d.split("-").map(Number) as [number, number, number];
  const wd = new Date(`${d}T00:00:00Z`).toLocaleDateString("en-IN", {
    weekday: "short",
    timeZone: "UTC",
  });
  return `${wd} ${day}/${m}`;
};

/** Client: check every billed date, then confirm or send changes. */
export function ClientDateCheck({ bill, onDone }: { bill: Bill; onDone: () => void }) {
  const { data } = useBillReview(bill);
  const [removed, setRemoved] = useState<Set<string>>(new Set()); // `${dog}|${date}`
  const [added, setAdded] = useState<{ dog_id: string; date: string }[]>([]);
  const [stayEdits, setStayEdits] = useState<Record<string, { start: string; end: string }>>({});
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);

  if (!data) return null;
  const days = billedDays(bill.lines);
  const dogIds = [...new Set([...bill.lines.map((l) => l.dog_id), ...data.dogs.map((d) => d.id)])];
  const dogName = (id: string) =>
    data.dogs.find((d) => d.id === id)?.name ??
    bill.lines.find((l) => l.dog_id === id)?.dog_name ??
    "Dog";

  const changes: DraftChange[] = [
    ...[...removed].map((k) => {
      const [dog_id, date] = k.split("|") as [string, string];
      return { change: "day_remove" as const, dog_id, date };
    }),
    ...added.map((a) => ({ change: "day_add" as const, ...a })),
    ...data.stays.flatMap((s) => {
      const edit = stayEdits[s.id];
      const cur = stayDates(s);
      if (!edit || (edit.start === cur.start && edit.end === cur.end)) return [];
      return [
        {
          change: "stay_dates" as const,
          dog_id: s.dog_id,
          stay_id: s.id,
          current_start: cur.start,
          current_end: cur.end,
          proposed_start: edit.start,
          proposed_end: edit.end,
        },
      ];
    }),
  ];
  const invalidStay = data.stays.find((s) => {
    const e = stayEdits[s.id];
    return e && (!e.start || !e.end || e.end < e.start);
  });
  const hasChanges = changes.length > 0 || note.trim() !== "";

  async function send() {
    if (invalidStay) return void toast.error("A stay can't end before it starts.");
    setBusy(true);
    const res = await submitReview(bill.id, changes, note);
    setBusy(false);
    if (!res.ok) return void toast.error(res.reason);
    toast.success(
      res.status === "final"
        ? "Thanks! Your bill is final and ready to pay."
        : "Sent. WoofAbode will check your changes and send the final bill.",
    );
    onDone();
  }

  return (
    <div className="space-y-4 rounded-2xl border border-warning bg-warning/10 p-5 print:hidden">
      <div>
        <h3 className="flex items-center gap-2 text-lg font-semibold">
          <CalendarCheck className="size-5" /> Check your dates before paying
        </h3>
        <p className="text-sm text-muted-foreground">
          These are the days we have for your dog{dogIds.length === 1 ? "" : "s"}. Tap a day they
          didn't come, add a day we missed, or correct a stay. If everything is right, tap{" "}
          <b>Dates are correct</b>.
        </p>
      </div>

      {dogIds.map((dogId) => {
        const billed = days.get(dogId) ?? [];
        const extra = added.filter((a) => a.dog_id === dogId);
        const stays = data.stays.filter((s) => s.dog_id === dogId);
        return (
          <div key={dogId} className="space-y-3 rounded-xl bg-card p-4">
            <div className="font-semibold">{dogName(dogId)}</div>

            <div className="space-y-2">
              <div className="text-sm font-medium">Day boarding</div>
              {billed.length === 0 && extra.length === 0 ? (
                <p className="text-sm text-muted-foreground">No day boarding on this bill.</p>
              ) : (
                <div className="flex flex-wrap gap-1.5">
                  {billed.map((d) => {
                    const key = `${dogId}|${d}`;
                    const off = removed.has(key);
                    return (
                      <button
                        key={d}
                        type="button"
                        onClick={() => {
                          const next = new Set(removed);
                          if (off) next.delete(key);
                          else next.add(key);
                          setRemoved(next);
                        }}
                        aria-pressed={off}
                        title={
                          off ? "Marked as not there. Tap to undo." : "Tap if your dog didn't come"
                        }
                        className={
                          off
                            ? "rounded-full border border-destructive bg-destructive/10 px-2.5 py-1 text-xs text-destructive line-through"
                            : "rounded-full border bg-background px-2.5 py-1 text-xs hover:border-primary"
                        }
                      >
                        {shortDate(d)}
                      </button>
                    );
                  })}
                  {extra.map((a) => (
                    <span
                      key={a.date}
                      className="inline-flex items-center gap-1 rounded-full border border-success bg-success/10 px-2.5 py-1 text-xs text-success"
                    >
                      + {shortDate(a.date)}
                      <button
                        type="button"
                        aria-label={`Remove ${formatDate(a.date)}`}
                        onClick={() => setAdded(added.filter((x) => x !== a))}
                      >
                        <X className="size-3" />
                      </button>
                    </span>
                  ))}
                </div>
              )}
              <AddDay
                month={bill.month}
                taken={[...billed, ...extra.map((a) => a.date)]}
                onAdd={(date) => setAdded([...added, { dog_id: dogId, date }])}
              />
            </div>

            {stays.length > 0 ? (
              <div className="space-y-2">
                <div className="text-sm font-medium">Home boarding</div>
                {stays.map((s) => {
                  const cur = stayDates(s);
                  const edit = stayEdits[s.id];
                  const nights = daysBetween(cur.start, cur.end);
                  return (
                    <div key={s.id} className="space-y-2 rounded-lg border p-3 text-sm">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span>
                          {formatDate(cur.start)} to {formatDate(cur.end)} ·{" "}
                          {nights === 0 ? "same day" : `${nights} night${nights === 1 ? "" : "s"}`}
                        </span>
                        {edit ? (
                          <Button
                            size="sm"
                            variant="ghost"
                            onClick={() => {
                              const next = { ...stayEdits };
                              delete next[s.id];
                              setStayEdits(next);
                            }}
                          >
                            Keep these dates
                          </Button>
                        ) : (
                          <Button
                            size="sm"
                            variant="outline"
                            onClick={() =>
                              setStayEdits({
                                ...stayEdits,
                                [s.id]: { start: cur.start, end: cur.end },
                              })
                            }
                          >
                            Different dates
                          </Button>
                        )}
                      </div>
                      {edit ? (
                        <div className="grid grid-cols-2 gap-2">
                          <Field label="Dropped off">
                            <Input
                              type="date"
                              aria-label="Dropped off"
                              value={edit.start}
                              onChange={(e) =>
                                setStayEdits({
                                  ...stayEdits,
                                  [s.id]: { ...edit, start: e.target.value },
                                })
                              }
                            />
                          </Field>
                          <Field label="Picked up">
                            <Input
                              type="date"
                              aria-label="Picked up"
                              value={edit.end}
                              min={edit.start}
                              onChange={(e) =>
                                setStayEdits({
                                  ...stayEdits,
                                  [s.id]: { ...edit, end: e.target.value },
                                })
                              }
                            />
                          </Field>
                        </div>
                      ) : null}
                    </div>
                  );
                })}
              </div>
            ) : null}
          </div>
        );
      })}

      <Field label="Anything else about these dates? (optional)">
        <Textarea
          aria-label="Anything else about these dates?"
          value={note}
          onChange={(e) => setNote(e.target.value)}
          rows={2}
        />
      </Field>

      {changes.length > 0 ? (
        <ul className="list-disc space-y-0.5 pl-5 text-sm">
          {changes.map((c, i) => (
            <li key={i}>{describeChange(c, dogName(c.dog_id))}</li>
          ))}
        </ul>
      ) : null}

      <Button size="lg" className="w-full sm:w-auto" disabled={busy} onClick={send}>
        <Check className="size-4" />
        {hasChanges ? "Send changes to WoofAbode" : "Dates are correct"}
      </Button>
    </div>
  );
}

function AddDay({
  month,
  taken,
  onAdd,
}: {
  month: string;
  taken: string[];
  onAdd: (date: string) => void;
}) {
  const [date, setDate] = useState("");
  return (
    <div className="flex flex-wrap items-end gap-2">
      <Input
        type="date"
        className="w-40 min-w-0"
        aria-label="A day we missed"
        min={firstDayOfMonth(month)}
        max={lastDayOfMonth(month)}
        value={date}
        onChange={(e) => setDate(e.target.value)}
      />
      <Button
        size="sm"
        variant="outline"
        disabled={!date}
        onClick={() => {
          if (date.slice(0, 7) !== month)
            return void toast.error("Pick a day in this bill's month.");
          if (taken.includes(date)) return void toast.error("That day is already on the bill.");
          onAdd(date);
          setDate("");
        }}
      >
        <Plus className="size-4" /> Add a day we missed
      </Button>
    </div>
  );
}

const CHANGE_TONE = { pending: "amber", accepted: "green", rejected: "red" } as const;
const CHANGE_LABEL = {
  pending: "Waiting",
  accepted: "Accepted",
  rejected: "Not accepted",
} as const;

/**
 * After the client has answered: the client sees their changes and the outcome; the admin accepts
 * or rejects each change and then makes the bill final. Also lets the admin finalize a bill the
 * client hasn't checked (for example a parent without an account, or one who paid in cash).
 */
export function DateReviewPanel({
  bill,
  isAdmin,
  onDone,
}: {
  bill: Bill;
  isAdmin: boolean;
  onDone: () => void;
}) {
  const { data, refetch } = useBillReview(bill);
  const [busy, setBusy] = useState(false);
  const status = bill.review_status ?? "final";
  if (!data) return null;
  const { changes } = data;
  const dogName = (id: string) =>
    data.dogs.find((d) => d.id === id)?.name ??
    bill.lines.find((l) => l.dog_id === id)?.dog_name ??
    "Dog";
  const pending = changes.filter((c) => c.status === "pending");

  if (!isAdmin && (status === "awaiting_client" || status === "draft")) return null;
  if (status === "final" && changes.length === 0 && !bill.client_note) {
    if (!isAdmin || !bill.finalized_at) return null;
    return (
      <p className="text-sm text-muted-foreground print:hidden">
        {bill.client_reviewed_at ? "Client confirmed the dates" : "Final bill"} ·{" "}
        {formatDate(toISTDate(bill.client_reviewed_at ?? bill.finalized_at))}
      </p>
    );
  }

  async function finalize() {
    setBusy(true);
    const res = await finalizeBill(bill);
    setBusy(false);
    if (!res.ok) return void toast.error(res.reason);
    res.warnings.forEach((w) => toast.warning(w));
    toast.success("Final bill sent. The client can pay it now.");
    onDone();
  }

  async function send() {
    setBusy(true);
    const res = await sendBillToClient(bill);
    setBusy(false);
    if (!res.ok) return void toast.error(res.reason);
    toast.success("Sent to the client to check the dates");
    onDone();
  }

  async function takeBack() {
    setBusy(true);
    const res = await takeBillBack(bill);
    setBusy(false);
    if (!res.ok) return void toast.error(res.reason);
    toast.success("Bill taken back. The client can't see it until you send it again.");
    onDone();
  }

  return (
    <div className="space-y-3 rounded-2xl border bg-card p-5 print:hidden">
      <h3 className="flex items-center gap-2 font-semibold">
        <CalendarCheck className="size-5" /> Date check
      </h3>

      {isAdmin && status === "draft" ? (
        <div className="space-y-3 text-sm">
          <p className="text-muted-foreground">
            Draft: the client can't see this bill yet. Check it and use Edit bill to fix anything,
            then send it to the client to check the dates.
          </p>
          {bill.status !== "paid" ? (
            <div className="flex flex-wrap gap-2">
              <Button size="sm" disabled={busy} onClick={send}>
                Send to client to check dates
              </Button>
              <Button size="sm" variant="outline" disabled={busy} onClick={finalize}>
                Make final without a date check
              </Button>
            </div>
          ) : null}
        </div>
      ) : null}

      {isAdmin && status === "awaiting_client" ? (
        <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
          <span className="text-muted-foreground">
            Waiting for the client to confirm the dates. They can't pay until the bill is final.
          </span>
          {bill.status !== "paid" ? (
            <span className="flex flex-wrap gap-2">
              <Button size="sm" variant="outline" disabled={busy} onClick={takeBack}>
                Take back to edit
              </Button>
              <Button size="sm" variant="outline" disabled={busy} onClick={finalize}>
                Make final without waiting
              </Button>
            </span>
          ) : null}
        </div>
      ) : null}

      {!isAdmin && status === "changes_requested" ? (
        <p className="text-sm">
          Thanks for checking. WoofAbode is looking at your changes and will send the final bill.
        </p>
      ) : null}
      {!isAdmin && status === "final" ? (
        <p className="text-sm text-muted-foreground">
          Your changes were reviewed. This is the final bill.
        </p>
      ) : null}

      {bill.client_note ? (
        <p className="rounded-xl bg-muted p-3 text-sm">
          <span className="font-medium">{isAdmin ? "Client's note" : "Your note"}:</span>{" "}
          {bill.client_note}
        </p>
      ) : null}

      {changes.map((c) => (
        <ChangeRow
          key={c.id}
          change={c}
          dogName={dogName(c.dog_id)}
          canDecide={isAdmin && c.status === "pending" && bill.status !== "paid"}
          onDecide={async (accept, adminNote) => {
            const res = await decideChange(bill, c, accept, adminNote);
            if (!res.ok) return void toast.error(res.reason);
            for (const r of res.results) {
              if (r.ok) r.warnings.forEach((w) => toast.warning(w));
              else toast.error(r.reason);
            }
            toast.success(accept ? "Change accepted and bill recalculated" : "Change rejected");
            await refetch();
            onDone();
          }}
        />
      ))}

      {isAdmin && status === "changes_requested" && bill.status !== "paid" ? (
        <div className="flex flex-wrap items-center justify-between gap-2 border-t pt-3">
          <span className="text-sm text-muted-foreground">
            {pending.length
              ? `Accept or reject ${pending.length} change${pending.length === 1 ? "" : "s"} first.`
              : "All changes reviewed. Send the final bill so the client can pay."}
          </span>
          <Button disabled={busy || pending.length > 0} onClick={finalize}>
            Make final bill
          </Button>
        </div>
      ) : null}
    </div>
  );
}

function ChangeRow({
  change,
  dogName,
  canDecide,
  onDecide,
}: {
  change: BillDateChange;
  dogName: string;
  canDecide: boolean;
  onDecide: (accept: boolean, note: string) => Promise<void>;
}) {
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const decide = async (accept: boolean) => {
    setBusy(true);
    await onDecide(accept, note);
    setBusy(false);
  };
  return (
    <div className="space-y-2 rounded-xl border px-3 py-2 text-sm">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span>{describeChange(change, dogName)}</span>
        <Pill tone={CHANGE_TONE[change.status]}>{CHANGE_LABEL[change.status]}</Pill>
      </div>
      {change.admin_note ? (
        <div className="text-muted-foreground">WoofAbode: {change.admin_note}</div>
      ) : null}
      {canDecide ? (
        <div className="flex flex-wrap items-center gap-2">
          <Input
            className="h-8 flex-1"
            placeholder="Reply to the client (optional)"
            value={note}
            onChange={(e) => setNote(e.target.value)}
          />
          <Button size="sm" disabled={busy} onClick={() => decide(true)}>
            Accept
          </Button>
          <Button size="sm" variant="outline" disabled={busy} onClick={() => decide(false)}>
            Reject
          </Button>
        </div>
      ) : null}
    </div>
  );
}
