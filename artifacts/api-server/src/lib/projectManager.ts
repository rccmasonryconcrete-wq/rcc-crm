import {
  db,
  companiesTable,
  jobsTable,
  notificationsTable,
  pmEmailsTable,
  pmMessagesTable,
  pmProjectsTable,
  pmQuestionsTable,
  companyProfilesTable,
  usersTable,
  clientsTable,
  type PmProject,
} from "@workspace/db";
import { and, asc, desc, eq, gte, isNotNull, isNull, lt, ne } from "drizzle-orm";
import { companyHasAccess } from "./billing";
import { appBaseUrl, sendBrandedEmail } from "./brandedEmail";
import { getCompanyProfile, type ProfileValues } from "./companyProfile";
import { getConnectStatus } from "./connect";
import { getCompanyIdentity } from "./companyIdentity";
import { loadProjects, type Project, type ProjectStep } from "./projectSteps";

// The project manager. It walks every project through its steps: emails the
// client when something changes, reminds whoever is holding things up, and
// asks the contractor when only they know the answer.
//
// Everything it says on its own is fixed wording filled with facts from the
// CRM. The AI is used only to answer clients' questions (projectManagerChat).

const DAY = 86_400_000;
const MAX_CLIENT_REMINDERS = 3;
// A quote gets the CRM's existing two-day follow-up first.
const FIRST_SIGNATURE_REMINDER_DAYS = 5;
const QUESTION_OVERDUE_DAYS = 3;

const firstOf = (p: Project) => p.clientFirstName || "there";
const usd = (cents: number) => `$${(cents / 100).toLocaleString("en-US", { minimumFractionDigits: 2 })}`;

export function formatDay(date: string): string {
  return new Date(`${date.slice(0, 10)}T12:00:00Z`).toLocaleDateString("en-US", {
    weekday: "long", month: "long", day: "numeric", timeZone: "UTC",
  });
}

type Email = { subject: string; text: string; button: string };

/** What the client is told when their project reaches a step. Null = no email. */
export function stepEmail(p: Project, company: string, canPayOnline: boolean): Email | null {
  switch (p.step) {
    case "deposit":
      if (!p.deposit?.remainingCents || !canPayOnline || p.depositEmailSentAt) return null;
      return {
        subject: `Next step with ${company}: your deposit`,
        text: `Hi ${firstOf(p)},\n\nThank you for signing. The next step is the ${p.deposit.percent}% deposit of ${usd(p.deposit.remainingCents)}. Once it's in, we'll get your start date set.\n\nYou can pay securely online from your project page.`,
        button: "Pay deposit",
      };
    case "schedule":
      return {
        subject: `${company} is getting your start date ready`,
        text: `Hi ${firstOf(p)},\n\nEverything we need from you is in. We're working on your start date now and will email you as soon as it's set.`,
        button: "See your project",
      };
    case "scheduled":
      if (!p.startDate) return null;
      return {
        subject: `You're on the schedule: ${formatDay(p.startDate)}`,
        text: `Hi ${firstOf(p)},\n\nYour project is scheduled to start ${formatDay(p.startDate)}. If anything changes, like the weather, we'll let you know by email.`,
        button: "See your project",
      };
    case "in_progress":
      return {
        subject: `${company} has started your project`,
        text: `Hi ${firstOf(p)},\n\nWork on your project is under way. You can check on it or ask us a question any time from your project page.`,
        button: "See your project",
      };
    default:
      // Quotes, invoices and review requests already have their own emails.
      return null;
  }
}

export function reminderEmail(p: Project, company: string, canPayOnline: boolean): Email | null {
  if (p.step === "waiting_signature") {
    return {
      subject: `Your quote from ${company} is ready when you are`,
      text: `Hi ${firstOf(p)},\n\nYour quote is still waiting for you. If you have a question or want something changed, just ask on your project page or reply to this email.`,
      button: "See your quote",
    };
  }
  if (p.step === "deposit" && p.deposit?.remainingCents && canPayOnline) {
    return {
      subject: `Reminder: deposit for your project with ${company}`,
      text: `Hi ${firstOf(p)},\n\nWe're ready to put you on the schedule. We just need the deposit of ${usd(p.deposit.remainingCents)} first. If you've already sent it another way, reply and let us know.`,
      button: "Pay deposit",
    };
  }
  return null;
}

/** What the contractor is asked while a step is waiting on them. */
export function contractorQuestion(p: Project): string | null {
  switch (p.step) {
    case "quote_needed":
      return `${p.clientName} asked for a quote. When will they have it?`;
    case "schedule":
      return `${p.clientName} is ready to go. What happens next? Tell me the start date, any permit, and anything you need from them.`;
    case "in_progress":
      return `How is ${p.clientName}'s job going? When do you expect to finish?`;
    case "final_invoice":
      return `${p.clientName}'s job is done. When will you send the final invoice?`;
    default:
      return null;
  }
}

async function sendOnce(opts: {
  companyId: number; project: Project; key: string; kind: string; email: Email; baseUrl: string;
}): Promise<boolean> {
  const { project } = opts;
  if (!project.clientEmail || !project.portalToken) return false;
  const [claimed] = await db
    .insert(pmEmailsTable)
    .values({
      companyId: opts.companyId, clientId: project.clientId,
      dedupeKey: `${opts.companyId}:${project.clientId}:${opts.key}`, kind: opts.kind, subject: opts.email.subject,
    })
    .onConflictDoNothing()
    .returning({ id: pmEmailsTable.id });
  if (!claimed) return false;
  try {
    await sendBrandedEmail({
      companyId: opts.companyId,
      to: project.clientEmail,
      subject: opts.email.subject,
      text: opts.email.text,
      button: { label: opts.email.button, url: `${opts.baseUrl}/portal/${project.portalToken}` },
      baseUrl: opts.baseUrl,
    });
    return true;
  } catch (err) {
    // Not sent, so let a later run try again.
    await db.delete(pmEmailsTable).where(eq(pmEmailsTable.id, claimed.id));
    throw err;
  }
}

export async function askContractor(companyId: number, clientId: number, kind: string, question: string): Promise<void> {
  await db.insert(pmQuestionsTable).values({ companyId, clientId, kind, question }).onConflictDoNothing();
}

async function handleProject(
  companyId: number, profile: ProfileValues, company: string, canPay: boolean,
  p: Project, state: PmProject | undefined, now: Date, baseUrl: string,
): Promise<void> {
  const where = and(eq(pmProjectsTable.companyId, companyId), eq(pmProjectsTable.clientId, p.clientId));
  if (!state) {
    const quiet = !profile.pmEnabledAt || p.activityAt < profile.pmEnabledAt;
    const [created] = await db
      .insert(pmProjectsTable)
      .values({ companyId, clientId: p.clientId, step: p.step, stepSince: now, quiet })
      .onConflictDoNothing()
      .returning();
    if (!created) return;
    state = created;
  } else if (state.step !== p.step) {
    const [moved] = await db
      .update(pmProjectsTable)
      .set({ step: p.step, stepSince: now, remindersSent: 0, lastReminderAt: null, quiet: false })
      .where(and(where, eq(pmProjectsTable.step, state.step)))
      .returning();
    if (!moved) return; // another run got here first
    // Questions about the old step no longer matter.
    await db
      .update(pmQuestionsTable)
      .set({ status: "dismissed" })
      .where(and(
        eq(pmQuestionsTable.companyId, companyId), eq(pmQuestionsTable.clientId, p.clientId),
        eq(pmQuestionsTable.status, "open"), ne(pmQuestionsTable.kind, "client_question"), ne(pmQuestionsTable.kind, p.step),
      ));
    state = moved;
  }
  if (p.step === "done") return;

  const since = state.stepSince.getTime();
  if (p.waitingOn === "contractor") {
    const question = contractorQuestion(p);
    const [last] = await db
      .select({ status: pmQuestionsTable.status, createdAt: pmQuestionsTable.createdAt, answeredAt: pmQuestionsTable.answeredAt })
      .from(pmQuestionsTable)
      .where(and(eq(pmQuestionsTable.companyId, companyId), eq(pmQuestionsTable.clientId, p.clientId), eq(pmQuestionsTable.kind, p.step)))
      .orderBy(desc(pmQuestionsTable.id))
      .limit(1);
    const dueAgain = last && last.status !== "open"
      && now.getTime() - (last.answeredAt ?? last.createdAt).getTime() >= profile.pmReminderDays * DAY;
    if (question && (!last || last.createdAt.getTime() < since || dueAgain)) await askContractor(companyId, p.clientId, p.step, question);
  }

  if (state.paused) return;
  if (!state.quiet) {
    const email = stepEmail(p, company, canPay);
    if (email) {
      const sent = await sendOnce({ companyId, project: p, key: `${p.step}:${since}`, kind: p.step, email, baseUrl });
      if (sent && p.step === "deposit" && p.jobId) {
        await db.update(jobsTable).set({ depositEmailSentAt: now }).where(and(eq(jobsTable.id, p.jobId), eq(jobsTable.companyId, companyId)));
      }
    }
  }

  if (p.waitingOn !== "client") return;
  const reminder = reminderEmail(p, company, canPay);
  if (!reminder) return;
  const gap = profile.pmReminderDays * DAY;
  const firstWait = p.step === "waiting_signature" ? Math.max(gap, FIRST_SIGNATURE_REMINDER_DAYS * DAY) : gap;
  const due = state.lastReminderAt ? state.lastReminderAt.getTime() + gap : since + firstWait;
  if (now.getTime() < due) return;
  if (state.remindersSent < MAX_CLIENT_REMINDERS && p.clientEmail) {
    const n = state.remindersSent + 1;
    await sendOnce({ companyId, project: p, key: `${p.step}:${since}:reminder${n}`, kind: "reminder", email: reminder, baseUrl });
    await db.update(pmProjectsTable).set({ remindersSent: n, lastReminderAt: now }).where(where);
  } else {
    // Emails aren't working (or there is no address), so a person should call.
    const [asked] = await db
      .select({ id: pmQuestionsTable.id })
      .from(pmQuestionsTable)
      .where(and(
        eq(pmQuestionsTable.companyId, companyId), eq(pmQuestionsTable.clientId, p.clientId),
        eq(pmQuestionsTable.kind, p.step), gte(pmQuestionsTable.createdAt, state.stepSince),
      ))
      .limit(1);
    if (!asked) {
      const what = p.step === "deposit" ? "pay the deposit" : "sign the quote";
      await askContractor(companyId, p.clientId, p.step, p.clientEmail
        ? `${p.clientName} hasn't answered ${MAX_CLIENT_REMINDERS} emails asking them to ${what}. It's worth a phone call. What did they say?`
        : `${p.clientName} has no email on file, so I can't remind them to ${what}. Can you call them?`);
    }
  }
}

async function flagOverdue(companyId: number, now: Date): Promise<void> {
  const cutoff = new Date(now.getTime() - QUESTION_OVERDUE_DAYS * DAY);
  const late = await db
    .update(pmQuestionsTable)
    .set({ overdueAt: now })
    .where(and(
      eq(pmQuestionsTable.companyId, companyId), eq(pmQuestionsTable.status, "open"),
      isNull(pmQuestionsTable.overdueAt), lt(pmQuestionsTable.createdAt, cutoff),
    ))
    .returning({ question: pmQuestionsTable.question, clientId: pmQuestionsTable.clientId });
  for (const q of late) {
    await db.insert(notificationsTable).values({
      companyId, type: "pm_overdue", title: "A client is waiting on you", message: q.question, relatedType: "client", relatedId: q.clientId,
    });
  }
}

/** Where the contractor's own alerts go. */
export async function contractorEmail(companyId: number): Promise<string | null> {
  const [company] = await db.select({ email: companiesTable.email }).from(companiesTable).where(eq(companiesTable.id, companyId));
  if (company?.email?.trim()) return company.email.trim();
  const [admin] = await db
    .select({ email: usersTable.email })
    .from(usersTable)
    .where(and(eq(usersTable.companyId, companyId), isNotNull(usersTable.email)))
    .orderBy(asc(usersTable.createdAt))
    .limit(1);
  return admin?.email ?? null;
}

async function sendDigest(companyId: number, today: string, baseUrl: string): Promise<void> {
  const open = await db
    .select({ question: pmQuestionsTable.question, overdueAt: pmQuestionsTable.overdueAt })
    .from(pmQuestionsTable)
    .where(and(eq(pmQuestionsTable.companyId, companyId), eq(pmQuestionsTable.status, "open")))
    .orderBy(asc(pmQuestionsTable.createdAt));
  const to = open.length ? await contractorEmail(companyId) : null;
  if (!to) return;
  const subject = open.length === 1 ? "1 client is waiting to hear from you" : `${open.length} questions need your answer`;
  const [claimed] = await db
    .insert(pmEmailsTable)
    .values({ companyId, dedupeKey: `${companyId}:digest:${today}`, kind: "digest", subject })
    .onConflictDoNothing()
    .returning({ id: pmEmailsTable.id });
  if (!claimed) return;
  const lines = open.slice(0, 10).map((q) => `${q.overdueAt ? "LATE: " : ""}${q.question}`);
  if (open.length > 10) lines.push(`And ${open.length - 10} more.`);
  try {
    await sendBrandedEmail({
      companyId, to, subject,
      text: `Here's what your project manager needs today:\n\n${lines.join("\n\n")}\n\nAnswer in a sentence or two and I'll pass it on to the client.`,
      button: { label: "Answer now", url: `${baseUrl}/project-manager` },
      baseUrl,
    });
  } catch (err) {
    await db.delete(pmEmailsTable).where(eq(pmEmailsTable.id, claimed.id));
    throw err;
  }
}

/** One pass over a company. Every part is safe to repeat. */
export async function runProjectManagerFor(companyId: number, today: string, now = new Date()): Promise<void> {
  const profile = await getCompanyProfile(companyId);
  if (!profile.pmEnabled) return;
  const baseUrl = appBaseUrl();
  const { name: company } = await getCompanyIdentity(companyId);
  const { ready: canPay } = await getConnectStatus(companyId, false);
  const projects = await loadProjects(companyId, profile.depositPercent, today);
  const states = new Map(
    (await db.select().from(pmProjectsTable).where(eq(pmProjectsTable.companyId, companyId))).map((s) => [s.clientId, s]),
  );
  for (const p of projects) {
    try {
      await handleProject(companyId, profile, company, canPay, p, states.get(p.clientId), now, baseUrl);
    } catch (err) {
      console.error(`[pm] Company ${companyId}, client ${p.clientId} failed:`, err);
    }
  }
  await flagOverdue(companyId, now);
  // The questions are on the Project manager screen either way.
  await sendDigest(companyId, today, baseUrl).catch((err) => console.error(`[pm] Daily email for company ${companyId} failed:`, err));
}

export async function runProjectManagerSweep(today: string): Promise<void> {
  const rows = await db
    .select({ company: companiesTable })
    .from(companyProfilesTable)
    .innerJoin(companiesTable, eq(companiesTable.id, companyProfilesTable.companyId))
    .where(eq(companyProfilesTable.pmEnabled, true));
  for (const { company } of rows) {
    if (!companyHasAccess(company)) continue;
    try {
      await runProjectManagerFor(company.id, today);
    } catch (err) {
      console.error(`[pm] Company ${company.id} failed:`, err);
    }
  }
}

/** Puts an update on the client's page and emails it. */
export async function tellClient(companyId: number, clientId: number, message: string, baseUrl: string, from: "contractor" | "assistant" = "contractor"): Promise<"emailed" | "page_only"> {
  const [client] = await db
    .select()
    .from(clientsTable)
    .where(and(eq(clientsTable.id, clientId), eq(clientsTable.companyId, companyId)));
  if (!client) throw new Error("Client not found");
  await db.insert(pmMessagesTable).values({ companyId, clientId, role: from, content: message });
  if (!client.email?.trim() || !client.portalToken) return "page_only";
  const { name } = await getCompanyIdentity(companyId);
  try {
    await sendBrandedEmail({
      companyId,
      to: client.email.trim(),
      subject: `An update on your project from ${name}`,
      text: `Hi ${client.firstName || "there"},\n\n${message}`,
      button: { label: "See your project", url: `${baseUrl}/portal/${client.portalToken}` },
      baseUrl,
    });
    return "emailed";
  } catch (err) {
    console.error(`[pm] Update email to client ${clientId} failed:`, err);
    return "page_only";
  }
}

export type { ProjectStep };
