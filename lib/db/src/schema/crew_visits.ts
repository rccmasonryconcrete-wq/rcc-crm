import { pgTable, serial, text, integer, timestamp, index, uniqueIndex, customType } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { companiesTable } from "./companies";
import { clientsTable } from "./clients";
import { leadsTable } from "./leads";
import { workersTable } from "./workers";

const bytea = customType<{ data: Buffer }>({ dataType: () => "bytea" });
const now = (name: string) => timestamp(name).notNull().defaultNow().$defaultFn(() => new Date());
const companyId = () => integer("company_id").notNull().references(() => companiesTable.id, { onDelete: "cascade" });

// One trip to a job by one crew member: Start to Finish.
export const crewVisitsTable = pgTable("crew_visits", {
  id: serial("id").primaryKey(),
  companyId: companyId(),
  leadId: integer("lead_id").notNull().references(() => leadsTable.id, { onDelete: "cascade" }),
  workerId: integer("worker_id").notNull().references(() => workersTable.id, { onDelete: "cascade" }),
  startedAt: now("started_at"),
  finishedAt: timestamp("finished_at"),
  outcome: text("outcome"), // done | return
  doneToday: text("done_today"),
  needed: text("needed"),
}, (t) => [
  index("crew_visits_lead_idx").on(t.companyId, t.leadId),
  uniqueIndex("crew_visits_one_open_idx").on(t.leadId, t.workerId).where(sql`finished_at IS NULL`),
]);

export const crewNotesTable = pgTable("crew_notes", {
  id: serial("id").primaryKey(),
  companyId: companyId(),
  leadId: integer("lead_id").notNull().references(() => leadsTable.id, { onDelete: "cascade" }),
  workerId: integer("worker_id").notNull().references(() => workersTable.id, { onDelete: "cascade" }),
  content: text("content").notNull(),
  createdAt: now("created_at"),
}, (t) => [index("crew_notes_lead_idx").on(t.companyId, t.leadId)]);

// Job pictures, kept in the database so they work on any host. Shrunk to
// about 1600px before saving.
export const jobPicturesTable = pgTable("job_pictures", {
  id: serial("id").primaryKey(),
  companyId: companyId(),
  clientId: integer("client_id").references(() => clientsTable.id, { onDelete: "cascade" }),
  leadId: integer("lead_id").references(() => leadsTable.id, { onDelete: "cascade" }),
  visitId: integer("visit_id").references(() => crewVisitsTable.id, { onDelete: "cascade" }),
  source: text("source").notNull(), // client | office | crew
  phase: text("phase"), // before | after (crew only)
  data: bytea("data").notNull(),
  createdAt: now("created_at"),
}, (t) => [
  index("job_pictures_lead_idx").on(t.companyId, t.leadId),
  index("job_pictures_client_idx").on(t.companyId, t.clientId),
  index("job_pictures_visit_idx").on(t.visitId),
]);
