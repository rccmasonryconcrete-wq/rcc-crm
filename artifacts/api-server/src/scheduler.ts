import cron from "node-cron";
import { randomUUID } from "node:crypto";
import { and, eq, isNull, lt, sql } from "drizzle-orm";
import { db, companiesTable, schedulerRunsTable } from "@workspace/db";
import { generatePlReport, generateBalanceSheet, sendPlNotification, previousMonthPeriod } from "./routes/accounting";
import { sendAutoLeadFollowUps } from "./routes/leads";
import { advanceInProgressJobs } from "./routes/jobs";
import { sendAutoJobReminders } from "./routes/reminders";
import { sendDueAuditLogEmails } from "./routes/audit-log";
import { sendWeeklyTaxFormDigest } from "./lib/taxFormDigest";
import { sweepUnpaidInvoiceAlerts } from "./lib/unpaidInvoiceAlerts";
import { runMarketingAutoSweep, runMarketingReplySweep } from "./routes/marketing";
import { sweepPlatUploadReminders } from "./lib/platUploadReminder";
import { sweepStaleAuthTokens } from "./lib/staleAuthTokenSweep";
import { sweepAutoCloseTimeEntries } from "./lib/timeEntryAutoClose";
import { syncAllQuickbooks } from "./lib/quickbooks";
import { runProjectManagerSweep } from "./lib/projectManager";
import { sweepExpiredAuditLogEntries } from "./lib/auditLogRetentionSweep";

// RCC's users are in US (Eastern) timezones while the server runs UTC. The
// in_progress flip is date-driven, so the sweep must use the same local
// "today" the users see — not the UTC date, which can be a day ahead and would
// advance jobs before they move off the Scheduled Leads page.
const COMPANY_TIMEZONE = "America/New_York";

// Today's date (YYYY-MM-DD) in the given IANA timezone. en-CA formats as
// YYYY-MM-DD, matching how start_date is stored.
function todayInZone(timeZone: string): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone }).format(new Date());
}

// Shift a YYYY-MM-DD date by `days`. UTC noon keeps the math clear of any
// DST edge that could shift the calendar day.
function addDaysToDate(date: string, days: number): string {
  const dt = new Date(date + "T12:00:00Z");
  dt.setUTCDate(dt.getUTCDate() + days);
  return dt.toISOString().slice(0, 10);
}

// Current Eastern wall-clock facts used to decide which sweeps are due.
export type EasternNow = { date: string; hour: number; weekday: string; dayOfMonth: number };

function easternNow(): EasternNow {
  const now = new Date();
  const date = todayInZone(COMPANY_TIMEZONE);
  const rawHour = Number(
    new Intl.DateTimeFormat("en-US", { timeZone: COMPANY_TIMEZONE, hour: "numeric", hour12: false }).format(now),
  );
  return {
    date,
    // Some ICU builds format midnight as "24" with hour12:false.
    hour: rawHour === 24 ? 0 : rawHour,
    weekday: new Intl.DateTimeFormat("en-US", { timeZone: COMPANY_TIMEZONE, weekday: "short" }).format(now),
    dayOfMonth: Number(date.slice(8, 10)),
  };
}

// ---------------------------------------------------------------------------
// Catch-up scheduling for daily/weekly/monthly sweeps.
//
// Production runs on autoscale: the machine sleeps when idle, and a classic
// exact-minute cron ("0 10 * * *") simply never fires if the instance is
// asleep at that moment. That is exactly what silently stopped the automatic
// lead follow-up emails — the server was only awake at 10:00 Eastern on days
// with morning traffic.
//
// Instead of firing at one exact minute, every sweep below declares when it
// becomes DUE (an Eastern hour, on a daily/weekly/monthly cadence). A
// half-hourly tick (plus one kick shortly after boot, since autoscale wakes
// on incoming traffic) runs every sweep whose current period is due and
// unclaimed. Weekly/monthly sweeps stay due for their whole period, so a
// process that sleeps through Monday (or the 1st) still catches up later in
// the week (or month).
//
// Exclusivity across instances and restarts comes from the scheduler_runs
// table: each sweep run first claims its (name, period_key) row with
// INSERT ... ON CONFLICT DO NOTHING, and only the winner runs. If a sweep
// throws at the top level (e.g. a cold DB connection right after wake-up)
// its claim is released so a later tick retries — a transient failure no
// longer costs the whole period. Retries and rare post-crash repeats are
// safe because every sweep is idempotent via its own per-row stamps/dedup
// (autoFollowUpSentAt, autoReminderSentAt, reminder_sent_at, notification
// dedup, P&L upserts, ...).
// ---------------------------------------------------------------------------

export type SweepCadence = "daily" | "weekly-monday" | "monthly-first";

type ScheduledSweep = {
  name: string;
  cadence: SweepCadence;
  // Eastern hour (0-23) at/after which the sweep becomes due on its
  // cadence's first day (every day / Monday / the 1st).
  dueHour: number;
  run: (todayEastern: string) => Promise<void>;
};

const WEEKDAY_OFFSET_FROM_MONDAY: Record<string, number> = {
  Mon: 0,
  Tue: 1,
  Wed: 2,
  Thu: 3,
  Fri: 4,
  Sat: 5,
  Sun: 6,
};

// If the sweep is currently due, returns the period key identifying THIS
// occurrence (used as the claim key in scheduler_runs); otherwise null.
//  - daily:         due from dueHour Eastern; key = the Eastern date
//  - weekly-monday: due from Monday dueHour through Sunday; key = that
//                   week's Monday date (so a Tue catch-up still counts as
//                   Monday's run and Monday's run blocks the rest of the week)
//  - monthly-first: due from the 1st at dueHour through month end; key =
//                   YYYY-MM
export function duePeriodKey(cadence: SweepCadence, dueHour: number, now: EasternNow): string | null {
  switch (cadence) {
    case "daily":
      return now.hour >= dueHour ? now.date : null;
    case "weekly-monday": {
      const offset = WEEKDAY_OFFSET_FROM_MONDAY[now.weekday] ?? 0;
      if (offset === 0 && now.hour < dueHour) return null;
      return addDaysToDate(now.date, -offset);
    }
    case "monthly-first": {
      if (now.dayOfMonth === 1 && now.hour < dueHour) return null;
      return now.date.slice(0, 7);
    }
  }
}

const sweeps: ScheduledSweep[] = [
  // Advance every company's qualifying jobs to status="in_progress" so the
  // persisted status is correct even when nobody opens the Scheduled Leads /
  // In Progress pages (those fire the same transition on mount). Due at 6am
  // Eastern: every continental US timezone has already crossed midnight, so
  // no user is still on the previous local date when the flip happens.
  {
    name: "advance-in-progress-jobs",
    cadence: "daily",
    dueHour: 6,
    run: async (today) => {
      const advanced = await advanceInProgressJobs(today);
      if (advanced > 0) {
        console.log(`[Scheduler] Advanced ${advanced} job(s) to in_progress (today=${today})`);
      }
    },
  },
  // Send the audit-log PDF to any admin subscriptions whose weekly/monthly
  // window has elapsed. Each subscription tracks its own last-sent timestamp
  // so the schedule self-paces — running daily just decides who's due.
  {
    name: "audit-log-emails",
    cadence: "daily",
    dueHour: 6,
    run: async () => {
      const result = await sendDueAuditLogEmails();
      if (result.sent > 0 || result.failed > 0) {
        console.log(`[Scheduler] Audit-log emails: sent=${result.sent} failed=${result.failed} considered=${result.considered}`);
      }
    },
  },
  // Automatic follow-up email to leads still in the "New Lead" stage 2+ days
  // after creation (quote not signed yet — signing auto-advances leads out
  // of "new"). Sends at most once per lead (autoFollowUpSentAt); manual
  // "Send Reminder" never blocks it. Due 10am Eastern = business hours.
  {
    name: "lead-follow-up-emails",
    cadence: "daily",
    dueHour: 10,
    run: async () => {
      const result = await sendAutoLeadFollowUps();
      if (result.sent > 0 || result.failed > 0) {
        console.log(
          `[Scheduler] Lead follow-up emails: sent=${result.sent} failed=${result.failed} considered=${result.considered}`,
        );
      }
    },
  },
  // Email each client a friendly appointment reminder ahead of their job's
  // scheduled start date (company-configurable lead time, default 2 days).
  // The sweep considers every not-yet-reminded job from tomorrow through the
  // lead-time window, so a day the server slept through can't permanently
  // skip a job's reminder. Sent at most once per job (auto_reminder_sent_at)
  // and jobs with no client email raise an admin alert instead.
  {
    name: "job-appointment-reminders",
    cadence: "daily",
    dueHour: 10,
    run: async (today) => {
      const result = await sendAutoJobReminders(today);
      if (result.sent > 0 || result.failed > 0) {
        console.log(
          `[Scheduler] Job appointment reminders: sent=${result.sent} failed=${result.failed} considered=${result.considered}`,
        );
      }
    },
  },
  // Raise an admin notification for every "sent" or "partial" invoice with
  // no payment activity for the configured threshold (default 14 days,
  // UNPAID_INVOICE_ALERT_DAYS to override). Deduped per invoice, so repeated
  // runs never stack alerts.
  {
    name: "unpaid-invoice-alerts",
    cadence: "daily",
    dueHour: 7,
    run: async (today) => {
      const result = await sweepUnpaidInvoiceAlerts(today);
      if (result.created > 0 || result.emailed > 0 || result.emailFailed > 0 || result.emailSkippedNoEmail > 0) {
        console.log(
          `[Scheduler] Unpaid-invoice alerts: created=${result.created} considered=${result.considered} emailed=${result.emailed} emailFailed=${result.emailFailed} emailSkippedNoEmail=${result.emailSkippedNoEmail} (today=${today})`,
        );
      }
    },
  },
  // One polite reminder email to customers of permit-flagged signed quotes
  // who still haven't uploaded their plat of survey after the configured
  // number of days (default 3, PLAT_UPLOAD_REMINDER_DAYS to override).
  // Deduped via signing_tokens.reminder_sent_at so it never sends twice.
  // Respects lead deletion tombstones and skips clients with no email.
  {
    name: "plat-upload-reminders",
    cadence: "daily",
    dueHour: 10,
    run: async (today) => {
      const result = await sweepPlatUploadReminders(today);
      if (result.sent > 0 || result.failed > 0) {
        console.log(
          `[Scheduler] Plat-upload reminders: sent=${result.sent} failed=${result.failed} considered=${result.considered} (today=${today})`,
        );
      }
    },
  },
  // Delete admin_invites and password_reset_tokens rows that have been
  // consumed/used or expired for more than ~30 days, plus scheduler claim
  // rows old enough to be useless. Pure housekeeping — pending, unexpired
  // tokens are never touched.
  {
    name: "stale-auth-token-cleanup",
    cadence: "daily",
    dueHour: 4,
    run: async () => {
      const result = await sweepStaleAuthTokens();
      if (result.invitesDeleted > 0 || result.resetTokensDeleted > 0) {
        console.log(
          `[Scheduler] Stale auth-token cleanup: invites=${result.invitesDeleted} resetTokens=${result.resetTokensDeleted}`,
        );
      }
      // Claims only matter within their own period; anything older than 90
      // days can never be consulted again.
      await db
        .delete(schedulerRunsTable)
        .where(lt(schedulerRunsTable.claimedAt, sql`NOW() - INTERVAL '90 days'`));
    },
  },
  // Delete audit-log rows older than the retention window (default ~1 year,
  // AUDIT_LOG_RETENTION_DAYS to override) so the table stays bounded while
  // recent history admins actually consult remains untouched.
  {
    name: "audit-log-retention",
    cadence: "daily",
    dueHour: 4,
    run: async () => {
      const result = await sweepExpiredAuditLogEntries();
      if (result.deleted > 0) {
        console.log(
          `[Scheduler] Audit-log retention: deleted=${result.deleted} rows older than ${result.retentionDays} day(s) (cutoff=${result.cutoff.toISOString()})`,
        );
      }
    },
  },
  // Close time-clock entries a worker forgot to clock out of (open >14h).
  // Closed at ZERO hours + flagged for admin correction (never silently
  // guessed) and an admin notification is raised. Due 4am Eastern — after
  // every US shift has plausibly ended.
  {
    name: "auto-close-time-entries",
    cadence: "daily",
    dueHour: 4,
    run: async () => {
      const result = await sweepAutoCloseTimeEntries();
      if (result.closed > 0) {
        console.log(`[Scheduler] Auto-closed ${result.closed} forgotten time entrie(s), notified=${result.notified}`);
      }
    },
  },
  // Weekly (due Monday 7am Eastern, catches up any day that week): email
  // each company's admin contact a summary of active workers still missing
  // a W-4 or W-9. Companies with nothing to report are skipped inside the
  // helper.
  {
    name: "tax-form-digest",
    cadence: "weekly-monday",
    dueHour: 7,
    run: async () => {
      const result = await sendWeeklyTaxFormDigest();
      if (result.sent > 0 || result.failed > 0 || result.skippedNoAdmin > 0) {
        console.log(
          `[Scheduler] Tax-form digest: sent=${result.sent} failed=${result.failed} ` +
            `skippedNoAdmin=${result.skippedNoAdmin} considered=${result.considered}`,
        );
      }
    },
  },
  // Monthly (due the 1st 8am Eastern, catches up any day that month):
  // previous-month P&L + balance sheet per company. generatePlReport/
  // generateBalanceSheet upsert by (period, company) and the notification is
  // gated on pl.notified, so re-runs are safe.
  {
    name: "monthly-financial-reports",
    cadence: "monthly-first",
    dueHour: 8,
    run: async () => {
      const period = previousMonthPeriod();
      console.log(`[Scheduler] Generating financial reports for ${period}`);
      const companies = await db.select({ id: companiesTable.id, name: companiesTable.name }).from(companiesTable);
      const failedCompanies: string[] = [];
      for (const company of companies) {
        try {
          const [pl, bs] = await Promise.all([
            generatePlReport(period, company.id),
            generateBalanceSheet(period, company.id),
          ]);

          if (!pl.notified) {
            await sendPlNotification(pl, bs);
          }

          console.log(`[Scheduler] Reports for ${period} (${company.name}) generated.`);
        } catch (err) {
          console.error(`[Scheduler] Failed to generate reports for ${period} (${company.name}):`, err);
          failedCompanies.push(company.name);
        }
      }
      // Rethrow if any company failed so the period claim is released and a
      // later tick retries the whole month. Safe for the companies that
      // already succeeded: reports upsert by (period, company) and the
      // notification is gated on pl.notified.
      if (failedCompanies.length > 0) {
        throw new Error(`Monthly reports failed for ${failedCompanies.length} company(ies): ${failedCompanies.join(", ")}`);
      }
    },
  },
];

// Period key each sweep last COMPLETED in this process — a cheap fast-path
// so settled sweeps skip the DB claim attempt on every tick. Correctness
// never depends on it; the scheduler_runs claim is the real gate.
const completedInProcess = new Map<string, string>();

// How long an unfinished claim stays exclusive. If the owning process dies
// mid-run (SIGKILL, autoscale eviction) its claim never gets a completed_at
// stamp, and once the lease expires any process may take it over — a crash
// costs at most one lease window, never the whole period (all sweeps are
// due by 10am Eastern, so even a worst-case crash recovers the same day).
// Deliberately generous: every sweep normally finishes in seconds, so the
// only way a takeover overlaps a still-alive owner is a sweep wedged for
// 2+ hours — and even then the owner-token fencing below keeps the claim
// bookkeeping correct and per-row stamps bound any duplicate work.
const CLAIM_LEASE_MINUTES = 120;

// Acquire the exclusive right to run `name` for `periodKey`. Returns the
// claim's fencing token when this process won either the fresh INSERT or a
// takeover of an expired, incomplete claim (crashed owner); null when the
// period is completed or another live process holds the lease. Completion
// and release must present the token, so a stale owner that lost its lease
// can never stamp or delete a successor's claim.
async function claimSweep(name: string, periodKey: string): Promise<string | null> {
  const owner = randomUUID();
  const inserted = await db
    .insert(schedulerRunsTable)
    .values({ name, periodKey, owner })
    .onConflictDoNothing()
    .returning({ name: schedulerRunsTable.name });
  if (inserted.length > 0) return owner;

  const takenOver = await db
    .update(schedulerRunsTable)
    .set({ owner, claimedAt: sql`NOW()` })
    .where(
      and(
        eq(schedulerRunsTable.name, name),
        eq(schedulerRunsTable.periodKey, periodKey),
        isNull(schedulerRunsTable.completedAt),
        lt(schedulerRunsTable.claimedAt, sql`NOW() - make_interval(mins => ${CLAIM_LEASE_MINUTES})`),
      ),
    )
    .returning({ name: schedulerRunsTable.name });
  if (takenOver.length > 0) {
    console.log(`[Scheduler] Took over expired claim for "${name}" (${periodKey}) — previous owner likely crashed`);
    return owner;
  }
  return null;
}

export async function runDueSweeps(): Promise<void> {
  const now = easternNow();
  for (const sweep of sweeps) {
    const periodKey = duePeriodKey(sweep.cadence, sweep.dueHour, now);
    if (!periodKey) continue;
    if (completedInProcess.get(sweep.name) === periodKey) continue;

    // Claim (name, periodKey) — exclusive across instances and restarts.
    // Losing the claim means another process completed (or is running)
    // this occurrence; just skip this tick.
    let owner: string | null = null;
    try {
      owner = await claimSweep(sweep.name, periodKey);
    } catch (err) {
      // e.g. table not created yet on a fresh database, or a cold
      // connection right after wake-up — retried on the next tick.
      console.error(`[Scheduler] Could not claim sweep "${sweep.name}" (${periodKey}):`, err);
      continue;
    }
    if (!owner) continue;

    const claimFilter = and(
      eq(schedulerRunsTable.name, sweep.name),
      eq(schedulerRunsTable.periodKey, periodKey),
      eq(schedulerRunsTable.owner, owner),
    );
    try {
      await sweep.run(now.date);
      // Completion stamp is what makes the claim permanent for the period;
      // without it the lease would expire and the sweep would re-run. Fenced
      // by owner: if this process somehow outlived its lease and a successor
      // took over, the stamp matches zero rows — the successor's claim is
      // untouched and IT decides the period's outcome.
      const stamped = await db
        .update(schedulerRunsTable)
        .set({ completedAt: sql`NOW()` })
        .where(claimFilter)
        .returning({ name: schedulerRunsTable.name });
      if (stamped.length > 0) {
        completedInProcess.set(sweep.name, periodKey);
      } else {
        console.warn(
          `[Scheduler] Sweep "${sweep.name}" (${periodKey}) finished after losing its lease — leaving successor's claim in charge`,
        );
      }
    } catch (err) {
      console.error(`[Scheduler] Sweep "${sweep.name}" failed (releasing claim to retry):`, err);
      // Release the claim so a later tick (any instance) retries this
      // period promptly. Fenced by owner + incomplete, and best-effort: if
      // the delete itself fails, lease expiry still lets a later tick take
      // the claim over.
      try {
        await db
          .delete(schedulerRunsTable)
          .where(and(claimFilter, isNull(schedulerRunsTable.completedAt)));
      } catch (releaseErr) {
        console.error(`[Scheduler] Failed to release claim for "${sweep.name}" (${periodKey}):`, releaseErr);
      }
    }
  }
}

// The claims table must exist before the first tick. It is also created by
// a startup migration, but that backfill runs AFTER the server starts
// listening (and thus after startScheduler) — on a brand-new database the
// first tick could otherwise race it. Idempotent and safe to run on every
// boot; failures are logged and the next tick's claim errors keep the
// scheduler harmlessly idle until the table exists.
async function ensureSchedulerRunsTable(): Promise<void> {
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS scheduler_runs (
      name text NOT NULL,
      period_key text NOT NULL,
      owner text,
      claimed_at timestamp NOT NULL DEFAULT now(),
      completed_at timestamp,
      PRIMARY KEY (name, period_key)
    )
  `);
  await db.execute(sql`ALTER TABLE scheduler_runs ADD COLUMN IF NOT EXISTS completed_at timestamp`);
  await db.execute(sql`ALTER TABLE scheduler_runs ADD COLUMN IF NOT EXISTS owner text`);
}

export function startScheduler() {
  // Half-hourly tick: run every sweep that is due and unclaimed.
  cron.schedule("*/30 * * * *", () => {
    void runDueSweeps();
  });

  // Boot kick: autoscale wakes on incoming traffic, so a fresh process is
  // often the first chance of the day to run overdue sweeps. Small delay
  // lets startup migrations finish and the DB pool warm up first.
  setTimeout(async () => {
    try {
      await ensureSchedulerRunsTable();
    } catch (err) {
      console.error("[Scheduler] Could not ensure scheduler_runs table (claims will retry next tick):", err);
    }
    void runDueSweeps();
  }, 60_000);

  // Every 15 minutes: copy new and changed invoices to QuickBooks for
  // companies that connected it.
  cron.schedule("7,22,37,52 * * * *", async () => {
    try {
      await syncAllQuickbooks();
    } catch (err) {
      console.error("[Scheduler] QuickBooks sync failed:", err);
    }
  });

  // Every 15 minutes in the daytime: the AI project manager looks for
  // projects that moved, reminders that are due and questions to ask. Only
  // companies that switched it on are touched. Each email is claimed in the
  // database before it is sent, so overlapping runs can't repeat one.
  let pmRunning = false;
  cron.schedule("*/15 * * * *", async () => {
    const now = easternNow();
    if (pmRunning || now.hour < 9 || now.hour >= 19) return;
    pmRunning = true;
    try {
      await runProjectManagerSweep(now.date);
    } catch (err) {
      console.error("[Scheduler] Project manager sweep failed:", err);
    } finally {
      pmRunning = false;
    }
  });

  // Every 15 minutes: marketing auto-run sweep. Each enabled company has an
  // Eastern HH:MM run time; the sweep fires once per Eastern day per company
  // (claim-first guard inside). GENERATE-ONLY — content lands in the review
  // screen with an admin notification; nothing sends without approval.
  cron.schedule("*/15 * * * *", async () => {
    try {
      await runMarketingAutoSweep();
    } catch (err) {
      console.error("[Scheduler] Marketing auto-run sweep failed:", err);
    }
  });

  // Every 30 minutes: poll the Outlook inbox for replies to sent cold
  // emails (matched by prospect address) so items get a "Replied" badge
  // and the per-angle stats stay current. Read-only against the mailbox.
  cron.schedule("*/30 * * * *", async () => {
    try {
      await runMarketingReplySweep();
    } catch (err) {
      console.error("[Scheduler] Marketing reply sweep failed:", err);
    }
  });

  console.log(
    `[Scheduler] Started: ${sweeps.length} catch-up sweeps on a 30-minute tick (+60s boot kick, DB-claimed per period), marketing sweeps on 15/30-minute crons`,
  );
}
