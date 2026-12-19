import { db, clientsTable, companyProfilesTable, crewNotesTable, crewVisitsTable, leadsTable, notificationsTable, pmProjectsTable, workersTable } from "@workspace/db";
import { and, desc, eq } from "drizzle-orm";
import { appBaseUrl, sendBrandedEmail } from "./brandedEmail";
import { askContractor, contractorEmail, tellClient } from "./projectManager";
import { writeClientUpdate } from "./projectManagerChat";

export type CrewUpdate = {
  companyId: number;
  leadId: number;
  workerName: string;
  kind: "comment" | "done" | "return";
  doneToday?: string | null;
  needed?: string | null;
  comment?: string | null;
};

function plainText(u: CrewUpdate): string {
  return [
    u.kind === "done" ? "The job is 100% done." : u.kind === "return" ? "They need to come back." : null,
    u.comment,
    u.doneToday && `Done today: ${u.doneToday}`,
    u.needed && `Still needed: ${u.needed}`,
  ].filter(Boolean).join("\n");
}

/**
 * Passes word from the job site on. The contractor always gets the crew's
 * own words. The client gets a short version written for them, and only when
 * the AI judges it fit to send; otherwise the contractor is asked.
 */
export async function relayCrewUpdate(u: CrewUpdate): Promise<void> {
  const [lead] = await db
    .select({ firstName: leadsTable.firstName, lastName: leadsTable.lastName, clientId: leadsTable.convertedToClientId })
    .from(leadsTable)
    .where(and(eq(leadsTable.id, u.leadId), eq(leadsTable.companyId, u.companyId)));
  if (!lead) return;
  const jobName = `${lead.firstName} ${lead.lastName}`.trim() || "a job";
  const text = plainText(u);
  const title = u.kind === "done" ? `${u.workerName} finished ${jobName}` : `${u.workerName} sent an update on ${jobName}`;

  await db.insert(notificationsTable).values({
    companyId: u.companyId, type: "crew_update", title, message: text, relatedType: "lead", relatedId: u.leadId,
  });
  const to = await contractorEmail(u.companyId);
  if (to) {
    await sendBrandedEmail({
      companyId: u.companyId, to, subject: title, text,
      button: { label: "See pictures and notes", url: `${appBaseUrl()}/project-manager` }, baseUrl: appBaseUrl(),
    }).catch((err) => console.error("[crew] Contractor email failed:", err));
  }

  if (!lead.clientId) return;
  const [profile] = await db.select().from(companyProfilesTable).where(eq(companyProfilesTable.companyId, u.companyId));
  if (!profile?.pmEnabled) return;
  const [state] = await db
    .select({ paused: pmProjectsTable.paused })
    .from(pmProjectsTable)
    .where(and(eq(pmProjectsTable.companyId, u.companyId), eq(pmProjectsTable.clientId, lead.clientId)));
  if (state?.paused) return;
  const [client] = await db
    .select({ firstName: clientsTable.firstName })
    .from(clientsTable)
    .where(and(eq(clientsTable.id, lead.clientId), eq(clientsTable.companyId, u.companyId)));

  const written = await writeClientUpdate(u.companyId, profile.pmTone, client?.firstName ?? "", text);
  if (written.send) {
    await tellClient(u.companyId, lead.clientId, written.message, appBaseUrl(), "assistant");
  } else if (u.kind !== "comment") {
    // A finished visit deserves a word to the client. A stray comment doesn't.
    await askContractor(u.companyId, lead.clientId, "client_question", `${title}:\n${text}\n\nWhat should I tell ${jobName}?`.slice(0, 1000));
  }
}

/** Recent word from the crew, for answering the client's questions. */
export async function recentCrewNotes(companyId: number, clientId: number): Promise<string[]> {
  const day = (d: Date) => d.toISOString().slice(0, 10);
  const onLead = and(eq(leadsTable.companyId, companyId), eq(leadsTable.convertedToClientId, clientId));
  const visits = await db
    .select({ at: crewVisitsTable.finishedAt, outcome: crewVisitsTable.outcome, doneToday: crewVisitsTable.doneToday, needed: crewVisitsTable.needed })
    .from(crewVisitsTable)
    .innerJoin(leadsTable, eq(leadsTable.id, crewVisitsTable.leadId))
    .where(and(eq(crewVisitsTable.companyId, companyId), onLead))
    .orderBy(desc(crewVisitsTable.id))
    .limit(5);
  const notes = await db
    .select({ at: crewNotesTable.createdAt, content: crewNotesTable.content })
    .from(crewNotesTable)
    .innerJoin(leadsTable, eq(leadsTable.id, crewNotesTable.leadId))
    .where(and(eq(crewNotesTable.companyId, companyId), onLead))
    .orderBy(desc(crewNotesTable.id))
    .limit(5);
  return [
    ...visits.filter((v) => v.at).map((v) => `${day(v.at!)}: ${v.outcome === "done" ? "crew says the job is done" : "crew will come back"}. ${v.doneToday ?? ""}${v.needed ? ` Still needed: ${v.needed}` : ""}`.trim()),
    ...notes.map((c) => `${day(c.at)}: ${c.content}`),
  ];
}

export async function crewNameMap(companyId: number): Promise<Map<number, string>> {
  const rows = await db.select({ id: workersTable.id, name: workersTable.name }).from(workersTable).where(eq(workersTable.companyId, companyId));
  return new Map(rows.map((r) => [r.id, r.name]));
}
