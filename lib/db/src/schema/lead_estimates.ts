import { pgTable, serial, text, integer, decimal, timestamp, jsonb, uniqueIndex, index } from "drizzle-orm/pg-core";
import { companiesTable } from "./companies";
import { leadsTable } from "./leads";

// One AI-generated material + labor estimate per lead. Claude reviews the
// lead's scope details and either asks clarifying questions (status
// "needs_input") or produces a material list with market-price budgeting
// and a labor-hours breakdown (status "ready"). Every field the office can
// tweak is stored here so edits survive regeneration decisions.
export const LEAD_ESTIMATE_STATUSES = ["needs_input", "ready"] as const;
export type LeadEstimateStatus = (typeof LEAD_ESTIMATE_STATUSES)[number];

// Shape of a single material line item (stored inside the `materials` jsonb
// array). Mirrors the estimate line-item shape the quote builder already
// uses so the two can share UI later.
export type MaterialLineItem = {
  name: string;
  quantity: number;
  unit: string;
  unitPrice: number;
  total: number;
};

// A single labor task with the hours Claude estimated for it.
export type LaborLineItem = {
  task: string;
  hours: number;
};

export const leadEstimatesTable = pgTable("lead_estimates", {
  id: serial("id").primaryKey(),
  companyId: integer("company_id").notNull().references(() => companiesTable.id),
  leadId: integer("lead_id").notNull().references(() => leadsTable.id, { onDelete: "cascade" }),
  // "needs_input" while Claude is waiting on answers to its questions,
  // "ready" once a material list + hours have been generated.
  status: text("status").notNull().default("needs_input"),
  // Snapshot of the scope the current estimate was built from, so the UI can
  // tell when the lead scope has drifted and offer a regenerate.
  scopeDetails: text("scope_details"),
  // Clarifying questions Claude asked (string[]) and the office's answers
  // (string[] aligned by index) that were fed back into the next generation.
  questions: jsonb("questions").$type<string[]>(),
  answers: jsonb("answers").$type<string[]>(),
  // The editable material list and its rolled-up budget.
  materials: jsonb("materials").$type<MaterialLineItem[]>(),
  materialsBudget: decimal("materials_budget", { precision: 12, scale: 2 }),
  // Total estimated labor hours plus an optional per-task breakdown.
  laborHours: decimal("labor_hours", { precision: 10, scale: 2 }),
  laborBreakdown: jsonb("labor_breakdown").$type<LaborLineItem[]>(),
  // A short human summary Claude produced (assumptions, method notes).
  summary: text("summary"),
  // Which model produced the estimate, for auditing.
  model: text("model"),
  generatedAt: timestamp("generated_at"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
}, (table) => [
  uniqueIndex("lead_estimates_lead_unique").on(table.leadId),
  index("lead_estimates_company_idx").on(table.companyId),
]);

export type LeadEstimate = typeof leadEstimatesTable.$inferSelect;
export type InsertLeadEstimate = typeof leadEstimatesTable.$inferInsert;
