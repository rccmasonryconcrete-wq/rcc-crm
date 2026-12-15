import { pgTable, serial, text, timestamp, integer, decimal, uniqueIndex } from "drizzle-orm/pg-core";
import { companiesTable } from "./companies";

export const workersTable = pgTable("workers", {
  id: serial("id").primaryKey(),
  companyId: integer("company_id").notNull().references(() => companiesTable.id),
  name: text("name").notNull(),
  email: text("email").notNull(),
  // Optional contact phone number for the worker. Stored as the raw
  // string the admin typed (formatting is applied in the UI). Used to
  // auto-fill the project-manager phone on quotes.
  phone: text("phone"),
  // One-time, high-entropy setup code (scrypt hash). Generated when the
  // admin creates the worker (and on admin-triggered credential resets),
  // shown to the admin exactly once, and consumed atomically when the
  // worker sets their password. NULL = no outstanding setup code.
  setupCodeHash: text("setup_code_hash"),
  // Personal login password (scrypt hash, see api-server lib/passwords).
  // NULL = the worker hasn't completed first-login password setup yet;
  // they must redeem their one-time setup code first.
  passwordHash: text("password_hash"),
  token: text("token").notNull().unique(),
  status: text("status").notNull().default("active"),
  // Role gates what worker-portal data and actions a crew member can see.
  // Values: "member" (default), "foreman", "project_manager".
  role: text("role").notNull().default("member"),
  // Payroll classification: "w2" (hourly with tax withholding) or "1099"
  // (paid per-job from the job's total value, no withholding).
  classification: text("classification").notNull().default("w2"),
  // Hourly rate for W2 workers. Stored as decimal text; null/0 means
  // unset (admin must fill before payroll can run).
  hourlyRate: decimal("hourly_rate", { precision: 10, scale: 2 }),
  // Per-worker federal income-tax withholding percent (e.g. 12 for 12%).
  // IL state / SS / Medicare are flat constants applied in the payroll
  // calculator; only the federal rate varies per worker.
  federalWithholdingPercent: decimal("federal_withholding_percent", { precision: 5, scale: 2 }),
  // Optional W-4 (W2) or W-9 (1099) tax form attached to the worker. The
  // file itself lives in Google Drive (same per-company tree as other
  // attachments); these columns just store the pointer + metadata so the
  // admin UI can show name/date and offer a view link.
  taxFormDriveFileId: text("tax_form_drive_file_id"),
  taxFormFileName: text("tax_form_file_name"),
  taxFormMimeType: text("tax_form_mime_type"),
  taxFormKind: text("tax_form_kind"),
  taxFormUploadedAt: timestamp("tax_form_uploaded_at"),
  // Default Davis-Bacon work classification (e.g. "Bricklayer",
  // "Laborer – Group 1") applied to this worker's time on certified-payroll
  // jobs when the entry doesn't carry its own. Free text — matched by name
  // against the job's work_classifications rows at report time.
  defaultWorkClassification: text("default_work_classification"),
  // Last four digits of the worker's SSN (or approved equivalent), used ONLY
  // as the WH-347 "individual identifying number" (rendered as XXX-XX-1234).
  // Never store the full SSN.
  ssnLastFour: text("ssn_last_four"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
}, (table) => [
  uniqueIndex("workers_company_email_idx").on(table.companyId, table.email),
]);

export type Worker = typeof workersTable.$inferSelect;
export type InsertWorker = typeof workersTable.$inferInsert;
