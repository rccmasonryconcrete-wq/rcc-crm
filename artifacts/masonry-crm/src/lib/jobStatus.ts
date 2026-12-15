import type { Job } from "@workspace/api-client-react";

// Today's date in the browser's local timezone as a YYYY-MM-DD string.
// `en-CA` formats as ISO (yyyy-MM-dd), which sorts/compares correctly
// against the `start_date` text column (also stored yyyy-MM-dd).
export function todayLocalDate(): string {
  return new Date().toLocaleDateString("en-CA");
}

// A job is "in progress" purely by date: it has a start date set and that
// date is today or earlier. Jobs with no start date (or a future one) stay
// on the Scheduled Leads page. Placement is date-driven only — the job's
// `status` field is reflected to "in_progress" separately and never used to
// decide which page a job appears on.
export function isJobInProgress(job: Pick<Job, "startDate">, today: string = todayLocalDate()): boolean {
  const sd = (job.startDate ?? "").trim();
  if (!sd) return false;
  return sd.slice(0, 10) <= today;
}

// Status to persist when a job is (re)scheduled to `newStartDate`.
// Placement between the Scheduled and In Progress pages is date-driven, but
// the persisted `status` badge should follow along: moving an in_progress
// job to a future date reverts it to "scheduled", and moving a scheduled
// job to today-or-earlier reflects it to "in_progress" immediately (rather
// than waiting for the next advance-in-progress sweep). Completed jobs are
// never rescheduled, and other statuses (e.g. "pending") pass through
// unchanged.
export function statusAfterReschedule(
  job: Pick<Job, "status">,
  newStartDate: string | null | undefined,
  today: string = todayLocalDate(),
): string {
  const sd = (newStartDate ?? "").trim().slice(0, 10);
  if (job.status === "in_progress" && (!sd || sd > today)) return "scheduled";
  if (job.status === "scheduled" && sd && sd <= today) return "in_progress";
  return job.status;
}
