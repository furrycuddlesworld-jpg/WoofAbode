import { CalendarDays, Pencil } from "lucide-react";
import { useState } from "react";

import { EmptyState, Pill, Stat } from "@/components/app/Common";
import { EditStay } from "@/components/app/EditStay";
import { Button } from "@/components/ui/button";
import { Calendar } from "@/components/ui/calendar";
import { MonthlyCharges } from "@/components/app/MonthlyCharges";
import { useAuth } from "@/lib/auth";
import { stayDates, stayNights } from "@/lib/billing";
import type { DayRecord } from "@/lib/billing";
import { formatDate, monthOf, todayIST } from "@/lib/dates";
import { useDayBoarding, useStays } from "@/lib/queries";
import { boardingCounts } from "@/lib/stats";
import type { Dog, StayRow } from "@/lib/types";
import { useAttendance } from "@/lib/useAttendance";
import { cn } from "@/lib/utils";

const STAY_STATUS: Record<
  StayRow["status"],
  { label: string; tone: "gray" | "brown" | "green" | "red" }
> = {
  scheduled: { label: "Upcoming", tone: "brown" },
  in_progress: { label: "Staying now", tone: "green" },
  completed: { label: "Completed", tone: "gray" },
  cancelled: { label: "Cancelled", tone: "red" },
};

export function StayStatusPill({ status }: { status: StayRow["status"] }) {
  const s = STAY_STATUS[status];
  return <Pill tone={s.tone}>{s.label}</Pill>;
}

export function BoardingPanel({ dog }: { dog: Dog }) {
  const { isApproved, isAdmin } = useAuth();
  const { data: days = [] } = useDayBoarding([dog.id]);
  const { data: stays = [] } = useStays([dog.id]);
  const counts = boardingCounts(dog.id, days, stays);
  const toDate = (d: string) => new Date(`${d}T00:00:00`);
  const present = days.filter((d) => d.status === "present").map((d) => toDate(d.date));
  const scheduled = days.filter((d) => d.status === "scheduled").map((d) => toDate(d.date));
  const absent = days.filter((d) => d.status === "absent").map((d) => toDate(d.date));
  const [picked, setPicked] = useState<string | null>(null);
  const [editStay, setEditStay] = useState<StayRow | null>(null);
  const sameDayHint = (n: number) => (n > 0 ? `nights · ${n} same-day` : "nights");

  return (
    <div className="space-y-5">
      {isApproved && !isAdmin ? <MonthlyCharges dog={dog} /> : null}
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        <Stat label="Day boarding this month" value={counts.daysThisMonth} hint="days" />
        <Stat label="Day boarding all time" value={counts.daysAllTime} hint="days" />
        <Stat
          label="Home boarding this month"
          value={counts.nightsThisMonth}
          hint={sameDayHint(counts.sameDayThisMonth)}
        />
        <Stat
          label="Home boarding all time"
          value={counts.nightsAllTime}
          hint={sameDayHint(counts.sameDayAllTime)}
        />
      </div>

      <div className="grid gap-5 md:grid-cols-[auto_1fr]">
        <div className="rounded-2xl border bg-card p-2">
          <Calendar
            mode="multiple"
            selected={present}
            modifiers={{
              scheduled,
              absent,
              picked: picked ? [toDate(picked)] : [],
            }}
            modifiersClassNames={{
              scheduled: "[&>button]:ring-2 [&>button]:ring-primary/50",
              absent: "[&>button]:line-through [&>button]:opacity-50",
              picked:
                "[&>button]:outline-2 [&>button]:outline-offset-1 [&>button]:outline-foreground",
            }}
            onDayClick={(date: Date) => {
              if (!isAdmin) return;
              const pad = (n: number) => String(n).padStart(2, "0");
              const iso = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
              setPicked((p) => (p === iso ? null : iso));
            }}
          />
          {isAdmin && picked ? (
            <DayEditor
              dog={dog}
              date={picked}
              status={days.find((d) => d.date === picked)?.status ?? null}
              onDone={() => setPicked(null)}
            />
          ) : null}
          <div className="flex flex-wrap gap-3 px-3 pb-2 text-xs text-muted-foreground">
            <span>Filled = attended</span>
            <span>Ring = booked</span>
            <span>Crossed = absent</span>
          </div>
          {isAdmin && !picked ? (
            <p className="px-3 pb-2 text-xs text-muted-foreground">Tap a day to change it.</p>
          ) : null}
        </div>
        <div className="space-y-2">
          <h3 className="font-semibold">Home boarding stays</h3>
          {stays.length === 0 ? (
            <EmptyState icon={<CalendarDays className="size-8" />} title="No stays yet" />
          ) : (
            [...stays].reverse().map((s) => {
              const { start, end } = stayDates(s);
              const n = stayNights(s);
              return (
                <div
                  key={s.id}
                  className="flex items-center justify-between rounded-xl border bg-card px-4 py-3"
                >
                  <div>
                    <div className="font-medium">
                      {formatDate(start)} → {formatDate(end)}
                    </div>
                    <div className="text-sm text-muted-foreground">
                      {n === 0 ? "Same-day stay" : `${n} night${n === 1 ? "" : "s"}`}
                      {s.status === "scheduled" ? " (tentative)" : ""}
                    </div>
                  </div>
                  <div className="flex items-center gap-2">
                    <StayStatusPill status={s.status} />
                    {isAdmin ? (
                      <Button
                        size="icon"
                        variant="ghost"
                        aria-label={`Edit stay from ${formatDate(start)}`}
                        onClick={() => setEditStay(s)}
                      >
                        <Pencil className="size-4" />
                      </Button>
                    ) : null}
                  </div>
                </div>
              );
            })
          )}
        </div>
      </div>
      {editStay ? (
        <EditStay
          key={editStay.id}
          stay={editStay}
          parentId={dog.owner_id}
          open
          onOpenChange={(o) => !o && setEditStay(null)}
        />
      ) : null}
    </div>
  );
}

const DAY_OPTIONS: { status: DayRecord["status"] | null; label: string }[] = [
  { status: "present", label: "Attended" },
  { status: "scheduled", label: "Booked" },
  { status: "absent", label: "Absent" },
  { status: null, label: "Clear" },
];

/** Admin: set one day of this dog's day boarding. Same billing rules as the attendance grid. */
function DayEditor({
  dog,
  date,
  status,
  onDone,
}: {
  dog: Dog;
  date: string;
  status: DayRecord["status"] | null;
  onDone: () => void;
}) {
  const { setDayStatus } = useAttendance();
  const [busy, setBusy] = useState(false);
  const pastMonth = monthOf(date) < monthOf(todayIST());

  async function choose(next: DayRecord["status"] | null) {
    if (next === status) return onDone();
    setBusy(true);
    try {
      await setDayStatus(dog, date, next);
      onDone();
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-2 border-t px-3 pb-2 pt-3">
      <div className="text-sm font-medium">{formatDate(date)}</div>
      <div className="grid grid-cols-4 gap-1.5">
        {DAY_OPTIONS.filter((o) => o.status !== null || status !== null).map((o) => (
          <Button
            key={o.label}
            size="sm"
            variant={o.status === status ? "default" : "outline"}
            disabled={busy}
            className={cn("px-2", o.status === null && "text-muted-foreground")}
            onClick={() => choose(o.status)}
          >
            {o.label}
          </Button>
        ))}
      </div>
      {pastMonth ? (
        <p className="text-xs text-muted-foreground">
          This month is over, so its bill is updated too, unless it is paid.
        </p>
      ) : null}
    </div>
  );
}
