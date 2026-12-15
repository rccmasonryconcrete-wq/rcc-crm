import { useEffect, useState } from "react";
import { CalendarDays, Loader2, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { useSetEstimateSiteVisitDate } from "@workspace/api-client-react";
import { useT } from "@/lib/i18n";
import { useToast } from "@/hooks/use-toast";

// Format a `yyyy-MM-dd` string for display without going through `new
// Date("yyyy-MM-dd")` (which parses as UTC and can shift the day in
// negative-offset timezones). Builds the date from local parts instead.
function formatSiteVisitDate(value: string): string {
  const [y, m, d] = value.split("-").map((n) => parseInt(n, 10));
  if (!y || !m || !d) return value;
  return new Date(y, m - 1, d).toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
    year: "numeric",
  });
}

function formatSiteVisitTime(value: string): string {
  const [hourText, minuteText] = value.split(":");
  const hour = Number(hourText);
  const minute = Number(minuteText);
  if (!Number.isInteger(hour) || !Number.isInteger(minute)) return value;
  const suffix = hour >= 12 ? "PM" : "AM";
  const displayHour = hour % 12 || 12;
  return `${displayHour}:${String(minute).padStart(2, "0")} ${suffix}`;
}

// Inline "Site Visit Date" button + picker for a draft estimate. Saving calls
// PUT /estimates/:id/site-visit, which auto-books (or updates) a single linked
// `site_visit` entry on the calendar. Alongside the date the picker also takes
// an optional start time and crew, which ride onto that calendar entry. Once a
// date exists the button shows it and switches to an edit/change state.
export function SiteVisitButton({
  estimateId,
  siteVisitDate,
  siteVisitTime,
  siteVisitCrew,
  onSaved,
}: {
  estimateId: number;
  siteVisitDate: string | null | undefined;
  siteVisitTime?: string | null | undefined;
  siteVisitCrew?: string | null | undefined;
  onSaved?: () => void;
}) {
  const t = useT();
  const { toast } = useToast();
  const [open, setOpen] = useState(false);
  const [value, setValue] = useState<string>(siteVisitDate ?? "");
  const [time, setTime] = useState<string>(siteVisitTime ?? "");
  const [crew, setCrew] = useState<string>(siteVisitCrew ?? "");
  const [savedDate, setSavedDate] = useState<string>(siteVisitDate ?? "");
  const [savedTime, setSavedTime] = useState<string>(siteVisitTime ?? "");
  const [savedCrew, setSavedCrew] = useState<string>(siteVisitCrew ?? "");
  const mutation = useSetEstimateSiteVisitDate();

  useEffect(() => {
    setSavedDate(siteVisitDate ?? "");
    setSavedTime(siteVisitTime ?? "");
    setSavedCrew(siteVisitCrew ?? "");
  }, [siteVisitDate, siteVisitTime, siteVisitCrew]);

  const current = savedDate.trim();
  const currentTime = savedTime.trim();
  const currentCrew = savedCrew.trim();
  const hasDate = current.length > 0;

  function save(nextValue: string, nextTime: string, nextCrew: string) {
    const trimmed = nextValue.trim();
    const trimmedTime = nextTime.trim();
    const trimmedCrew = nextCrew.trim();
    const hasNextDate = trimmed.length > 0;
    mutation.mutate(
      {
        id: estimateId,
        data: {
          siteVisitDate: hasNextDate ? trimmed : null,
          siteVisitTime: hasNextDate && trimmedTime.length > 0 ? trimmedTime : null,
          siteVisitCrew: hasNextDate && trimmedCrew.length > 0 ? trimmedCrew : null,
        },
      },
      {
        onSuccess: () => {
          setSavedDate(hasNextDate ? trimmed : "");
          setSavedTime(hasNextDate ? trimmedTime : "");
          setSavedCrew(hasNextDate ? trimmedCrew : "");
          setOpen(false);
          onSaved?.();
          toast({
            title: hasNextDate
              ? t("quote.siteVisitSavedToast")
              : t("quote.siteVisitClearedToast"),
          });
        },
        onError: (err) => {
          toast({
            title: t("quote.siteVisitFailed"),
            description: err instanceof Error ? err.message : undefined,
            variant: "destructive",
          });
        },
      },
    );
  }

  return (
    <Popover
      open={open}
      onOpenChange={(o) => {
        setOpen(o);
        if (o) {
          setValue(current);
          setTime(currentTime);
          setCrew(currentCrew);
        }
      }}
    >
      <PopoverTrigger asChild>
        <Button
          variant="outline"
          size="sm"
          className="rounded-lg h-7 gap-1 text-xs"
          onClick={(e) => e.stopPropagation()}
          data-testid={`button-site-visit-${estimateId}`}
        >
          <CalendarDays className="h-3.5 w-3.5 text-violet-600" />
          {hasDate ? (
            <>
              {formatSiteVisitDate(current)}
              {currentTime ? ` · ${formatSiteVisitTime(currentTime)}` : ""}
            </>
          ) : t("quote.siteVisitDate")}
        </Button>
      </PopoverTrigger>
      <PopoverContent
        className="w-64 p-3"
        onClick={(e) => e.stopPropagation()}
      >
        <label className="text-xs font-medium text-muted-foreground">
          {t("quote.siteVisitDate")}
        </label>
        <Input
          type="date"
          value={value}
          onChange={(e) => setValue(e.target.value)}
          className="mt-1 h-9 rounded-lg bg-background"
          data-testid={`input-site-visit-${estimateId}`}
        />
        <label className="mt-3 block text-xs font-medium text-muted-foreground">
          {t("quote.siteVisitTime")}
        </label>
        <Input
          type="time"
          value={time}
          onChange={(e) => setTime(e.target.value)}
          disabled={value.trim().length === 0}
          className="mt-1 h-9 rounded-lg bg-background"
          data-testid={`input-site-visit-time-${estimateId}`}
        />
        <label className="mt-3 block text-xs font-medium text-muted-foreground">
          {t("quote.siteVisitCrew")}
        </label>
        <Input
          type="text"
          value={crew}
          onChange={(e) => setCrew(e.target.value)}
          disabled={value.trim().length === 0}
          placeholder={t("quote.siteVisitCrewPlaceholder")}
          className="mt-1 h-9 rounded-lg bg-background"
          data-testid={`input-site-visit-crew-${estimateId}`}
        />
        <div className="mt-3 flex items-center justify-between gap-2">
          {hasDate ? (
            <Button
              variant="ghost"
              size="sm"
              className="h-8 px-2 text-xs text-destructive hover:text-destructive"
              disabled={mutation.isPending}
              onClick={() => save("", "", "")}
              data-testid={`button-site-visit-clear-${estimateId}`}
            >
              <X className="h-3.5 w-3.5 mr-1" />
              {t("common.cancel")}
            </Button>
          ) : (
            <span />
          )}
          <Button
            size="sm"
            className="h-8 px-3 text-xs rounded-lg bg-violet-600 hover:bg-violet-700 text-white"
            disabled={mutation.isPending || value.trim().length === 0}
            onClick={() => save(value, time, crew)}
            data-testid={`button-site-visit-save-${estimateId}`}
          >
            {mutation.isPending ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              t("common.save")
            )}
          </Button>
        </div>
      </PopoverContent>
    </Popover>
  );
}
