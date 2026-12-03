import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Ban, Pencil } from "lucide-react";
import { useMemo, useState } from "react";
import { toast } from "sonner";

import { StayStatusPill } from "@/components/app/BoardingPanel";
import { EmptyState, Pill } from "@/components/app/Common";
import { EditStay } from "@/components/app/EditStay";
import { StayActions } from "@/components/app/StayActions";
import { Button } from "@/components/ui/button";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { supabase } from "@/integrations/supabase/client";
import { stayDates, stayNights } from "@/lib/billing";
import { formatDate, formatINR } from "@/lib/dates";
import { useProfiles, useRates } from "@/lib/queries";
import { stayMoney, type StayMoney, type StayPayment } from "@/lib/stay-money";
import type { Bill, Dog, StayRow } from "@/lib/types";

const PAYMENT: Record<
  StayPayment,
  { label: string; tone: "gray" | "brown" | "green" | "red" | "amber" }
> = {
  paid: { label: "Paid", tone: "green" },
  partly_paid: { label: "Partly paid", tone: "amber" },
  unpaid: { label: "Unpaid", tone: "red" },
  to_confirm: { label: "Payment to confirm", tone: "amber" },
  not_billed: { label: "Not billed yet", tone: "gray" },
  cancelled: { label: "No charge", tone: "gray" },
  unknown: { label: "Unknown", tone: "gray" },
};

type BillLite = Pick<Bill, "id" | "parent_id" | "month" | "status" | "lines">;

/** Every home-boarding stay (including imported history), with charges and payment status. */
function useAllStays() {
  return useQuery({
    queryKey: ["stays", "all-with-bills"],
    queryFn: async () => {
      const [stays, bills, payments] = await Promise.all([
        supabase.from("stays").select("*").order("planned_start", { ascending: false }),
        supabase.from("bills").select("id, parent_id, month, status, lines"),
        supabase.from("payments").select("bill_id").eq("status", "to_confirm"),
      ]);
      const error = stays.error ?? bills.error ?? payments.error;
      if (error) throw error;
      return {
        stays: (stays.data ?? []) as StayRow[],
        bills: (bills.data ?? []) as BillLite[],
        awaiting: new Set(((payments.data ?? []) as { bill_id: string }[]).map((p) => p.bill_id)),
      };
    },
  });
}

type Row = { stay: StayRow; dog: Dog | undefined; parent: string; money: StayMoney };

export function AllStays({ dogs }: { dogs: Dog[] }) {
  const { data, isLoading } = useAllStays();
  const { data: profiles = [] } = useProfiles();
  const dogIds = useMemo(() => dogs.map((d) => d.id), [dogs]);
  const { data: rates = [] } = useRates(dogIds);
  const [status, setStatus] = useState("active");
  const [dogFilter, setDogFilter] = useState("all");
  const [payFilter, setPayFilter] = useState("all");
  const [editing, setEditing] = useState<StayRow | null>(null);

  const dogById = new Map(dogs.map((d) => [d.id, d]));
  const nameById = new Map(profiles.map((p) => [p.id, p.full_name || p.email]));

  const rows: Row[] = (data?.stays ?? []).map((stay) => {
    const dog = dogById.get(stay.dog_id);
    const parentBills = (data?.bills ?? []).filter((b) => b.parent_id === dog?.owner_id);
    return {
      stay,
      dog,
      parent: dog?.owner_id ? (nameById.get(dog.owner_id) ?? "") : "",
      money: stayMoney(stay, rates, parentBills, data?.awaiting),
    };
  });

  const shown = rows.filter(({ stay, money }) => {
    if (dogFilter !== "all" && stay.dog_id !== dogFilter) return false;
    if (status === "active" && !["scheduled", "in_progress"].includes(stay.status)) return false;
    if (!["all", "active"].includes(status) && stay.status !== status) return false;
    if (payFilter === "owed" && !["unpaid", "partly_paid", "to_confirm"].includes(money.payment)) {
      return false;
    }
    if (payFilter !== "all" && payFilter !== "owed" && money.payment !== payFilter) return false;
    return true;
  });
  const total = shown.reduce((s, r) => s + (r.money.amount ?? 0), 0);

  return (
    <div className="space-y-3">
      <div className="grid gap-2 sm:grid-cols-3">
        <Select value={status} onValueChange={setStatus}>
          <SelectTrigger aria-label="Stay status">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="active">Upcoming and staying now</SelectItem>
            <SelectItem value="scheduled">Upcoming</SelectItem>
            <SelectItem value="in_progress">Staying now</SelectItem>
            <SelectItem value="completed">Completed</SelectItem>
            <SelectItem value="cancelled">Cancelled</SelectItem>
            <SelectItem value="all">All stays</SelectItem>
          </SelectContent>
        </Select>
        <Select value={dogFilter} onValueChange={setDogFilter}>
          <SelectTrigger aria-label="Dog">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">All dogs</SelectItem>
            {dogs.map((d) => (
              <SelectItem key={d.id} value={d.id}>
                {d.name}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Select value={payFilter} onValueChange={setPayFilter}>
          <SelectTrigger aria-label="Payment">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">Any payment status</SelectItem>
            <SelectItem value="owed">Money owed</SelectItem>
            <SelectItem value="paid">Paid</SelectItem>
            <SelectItem value="not_billed">Not billed yet</SelectItem>
            <SelectItem value="to_confirm">Payment to confirm</SelectItem>
          </SelectContent>
        </Select>
      </div>

      {isLoading ? <p className="text-sm text-muted-foreground">Loading stays…</p> : null}
      {!isLoading && shown.length === 0 ? <EmptyState title="No stays match" /> : null}

      {shown.length ? (
        <div className="overflow-hidden rounded-2xl border bg-card">
          <div className="hidden grid-cols-[1.2fr_1.6fr_1fr_1fr_1.4fr] gap-3 border-b bg-muted/50 px-4 py-2 text-xs font-semibold text-muted-foreground md:grid">
            <span>Dog</span>
            <span>Dates</span>
            <span className="text-right">Charges</span>
            <span>Payment</span>
            <span className="text-right">Actions</span>
          </div>
          <ul className="divide-y">
            {shown.map((row) => (
              <StayLine key={row.stay.id} row={row} onEdit={() => setEditing(row.stay)} />
            ))}
          </ul>
          <div className="flex justify-between border-t bg-muted/30 px-4 py-2 text-sm">
            <span className="text-muted-foreground">
              {shown.length} stay{shown.length === 1 ? "" : "s"}
            </span>
            <span className="font-semibold">{formatINR(total)}</span>
          </div>
        </div>
      ) : null}

      {editing ? (
        <EditStay
          key={editing.id}
          stay={editing}
          parentId={dogById.get(editing.dog_id)?.owner_id ?? null}
          open
          onOpenChange={(o) => !o && setEditing(null)}
        />
      ) : null}
    </div>
  );
}

function StayLine({ row, onEdit }: { row: Row; onEdit: () => void }) {
  const { stay, dog, parent, money } = row;
  const { start, end } = stayDates(stay);
  const nights = stayNights(stay);
  const pay = PAYMENT[money.payment];
  const queryClient = useQueryClient();

  async function cancel() {
    if (
      !window.confirm(
        `Cancel ${dog?.name ?? "this dog"}'s stay? It stays in the list as cancelled.`,
      )
    )
      return;
    const { error } = await supabase
      .from("stays")
      .update({ status: "cancelled" })
      .eq("id", stay.id);
    if (error) return void toast.error(error.message);
    toast.success("Stay cancelled");
    queryClient.invalidateQueries({ queryKey: ["stays"] });
  }
  return (
    <li className="grid grid-cols-[1fr_auto] items-center gap-x-3 gap-y-1 px-4 py-3 md:grid-cols-[1.2fr_1.6fr_1fr_1fr_1.4fr]">
      <div className="min-w-0">
        <div className="truncate font-semibold">{dog?.name ?? "Unknown dog"}</div>
        <div className="truncate text-xs text-muted-foreground">{parent || "No parent linked"}</div>
      </div>
      <div className="col-span-2 row-start-2 text-sm md:col-span-1 md:row-start-auto">
        <div>
          {formatDate(start)} → {formatDate(end)}
        </div>
        <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
          <span>{nights === 0 ? "Same-day" : `${nights} night${nights === 1 ? "" : "s"}`}</span>
          <StayStatusPill status={stay.status} />
          {stay.imported ? <Pill>Imported</Pill> : null}
        </div>
      </div>
      <div className="row-start-3 text-sm md:row-start-auto md:text-right">
        {money.amount == null ? (
          <span className="text-muted-foreground">No rate set</span>
        ) : (
          <span className="font-semibold">
            {formatINR(money.amount)}
            {money.estimate && stay.status !== "cancelled" ? (
              <span className="font-normal text-muted-foreground"> est.</span>
            ) : null}
          </span>
        )}
        {stay.night_rate_override != null ? (
          <div className="text-xs text-muted-foreground">
            Special {formatINR(Number(stay.night_rate_override))}/night
          </div>
        ) : null}
        {money.billed != null ? (
          <div className="text-xs text-warning-foreground">Billed {formatINR(money.billed)}</div>
        ) : null}
      </div>
      <div className="row-start-3 justify-self-end md:row-start-auto md:justify-self-start">
        <Pill tone={pay.tone}>{pay.label}</Pill>
      </div>
      <div className="col-start-2 row-start-1 flex flex-wrap justify-end gap-1 md:col-start-auto md:row-start-auto">
        <StayActions stay={stay} dog={dog} />
        <Button size="sm" variant="ghost" onClick={onEdit} aria-label={`Edit ${dog?.name}'s stay`}>
          <Pencil className="size-4" /> Edit
        </Button>
        {stay.status === "scheduled" ? (
          <Button
            size="sm"
            variant="ghost"
            onClick={cancel}
            aria-label={`Cancel ${dog?.name}'s stay`}
          >
            <Ban className="size-4" /> Cancel
          </Button>
        ) : null}
      </div>
    </li>
  );
}
