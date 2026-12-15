import { db, clientsTable, leadsTable, estimatesTable, jobsTable, jobDocumentsTable, jobPhotosTable, jobExpensesTable, invoicesTable, scheduleTable, signingTokensTable, companiesTable, leadAttachmentsTable, leadContractsTable, notificationsTable, type Lead } from "@workspace/db";
import { eq, sql, and, or, inArray, isNull, ne } from "drizzle-orm";

type Database = typeof db;
type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];
export type DbOrTx = Database | Transaction;

// Stage weighting used by the supersede pass:
// scheduled > rtp > completed > new.
// Rationale: a "scheduled" lead represents work the team is actively
// running, so it should win over any other lead for the same client. An
// "rtp" lead (signed quote, ready to proceed) is also active in-flight
// work and must never be displaced by a duplicate — a missing entry here
// once made rtp leads score 0 and lose to a fresh "new" duplicate, which
// silently kicked signed jobs out of the RTP pipeline. A "completed"
// lead represents finished work and is preferred over a raw "new" lead
// (a re-quote / portal resubmit), which is usually noise. When stages
// tie, the most recently created lead wins so that fresh edits don't
// disappear behind stale rows.
//
// Every value of leads.stage MUST have an entry in BOTH weight maps in
// this file — an unlisted stage scores 0 and loses to everything.
const SUPERSEDE_STAGE_WEIGHT: Record<string, number> = {
  scheduled: 4,
  rtp: 3,
  completed: 2,
  new: 1,
};

function normalizePhone(phone: string | null | undefined): string | null {
  if (!phone) return null;
  const digits = phone.replace(/\D/g, "");
  if (digits.length < 7) return null;
  return digits.length >= 10 ? digits.slice(-10) : digits;
}

function normalizeEmail(email: string | null | undefined): string | null {
  if (!email) return null;
  const trimmed = email.trim().toLowerCase();
  return trimmed.length > 0 && trimmed.includes("@") ? trimmed : null;
}

function normalizeName(first: string, last: string): string {
  return `${first} ${last}`.trim().toLowerCase().replace(/\s+/g, " ");
}

// Serialize concurrent client-creation requests for the same person within
// the current transaction. Wrapping the lookup + insert in a transaction is
// not enough on its own: under READ COMMITTED isolation, two concurrent
// transactions can both miss each other's pending INSERT and each create a
// duplicate row. Acquiring a transaction-scoped advisory lock keyed by the
// company + the same identity fields the dedup logic matches on forces the
// second request to wait for the first to commit, after which its lookup
// will see the just-inserted row and reuse it.
//
// The locks are taken in a fixed order (email, then phone+name) so two
// concurrent requests cannot deadlock by acquiring them in opposite order.
export async function acquireClientDedupLock(
  tx: DbOrTx,
  companyId: number,
  firstName: string,
  lastName: string,
  phone?: string | null,
  email?: string | null,
): Promise<void> {
  const normEmail = normalizeEmail(email);
  const normPhone = normalizePhone(phone);
  const normName = normalizeName(firstName, lastName);

  if (normEmail) {
    const key = `client:${companyId}:email:${normEmail}`;
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${key})::bigint)`);
  }
  if (normPhone && normName) {
    const key = `client:${companyId}:phone:${normPhone}:${normName}`;
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${key})::bigint)`);
  }
}

// Look up an existing job_expenses row in the same company that has the
// same date + amount + materials (category + description) as the receipt
// the caller is about to insert. Used by both the admin and worker-portal
// receipt-create endpoints to short-circuit a brand-new insert when the
// uploader has clearly re-submitted a receipt that's already on file.
//
// Match rules (per task-257):
// - Per-company only: one company's expenses can never block another's.
// - `date` is compared exactly (already a YYYY-MM-DD string at this layer).
// - `amount` is normalized to the schema's decimal(12,2) precision so
//   that `42`, `42.0`, and `42.00` all collide with a stored `"42.00"`.
// - Category + description are compared case-insensitively after trimming
//   collapsed whitespace, so "Home Depot " vs "home depot" matches.
//
// `jobId` is accepted in the signature for context / future scoping but is
// deliberately NOT part of the WHERE clause — duplicates across jobs in
// the same company should still be caught (e.g. a worker re-uploading the
// same receipt under the wrong job).
export async function findDuplicateExpense(
  companyId: number,
  _jobId: number,
  date: string,
  amount: number,
  category: string,
  description: string,
  dbOrTx: DbOrTx = db,
): Promise<number | null> {
  if (!Number.isFinite(amount)) return null;
  const normAmount = amount.toFixed(2);
  const trimmedDesc = description.trim();
  if (!trimmedDesc) return null;
  const normCategory = category.trim().toLowerCase();

  const rows = await dbOrTx
    .select({ id: jobExpensesTable.id })
    .from(jobExpensesTable)
    .where(and(
      eq(jobExpensesTable.companyId, companyId),
      // job_expenses.date is a `date` column — drizzle returns/binds it as
      // a YYYY-MM-DD string, so an equality compare on the raw text is
      // exactly what "same date" means here.
      sql`${jobExpensesTable.date} = ${date}`,
      // amount is decimal(12,2) stored as text; compare numerically so
      // 42 vs 42.00 vs 42.0 all collide.
      sql`${jobExpensesTable.amount}::numeric = ${normAmount}::numeric`,
      sql`lower(trim(${jobExpensesTable.category})) = ${normCategory}`,
      sql`lower(regexp_replace(trim(${jobExpensesTable.description}), '[[:space:]]+', ' ', 'g')) = ${trimmedDesc.toLowerCase().replace(/\s+/g, " ")}`,
    ))
    .limit(1);
  return rows.length > 0 ? rows[0].id : null;
}

// ---------------------------------------------------------------------------
// Fuzzy scan-time duplicate catcher (task-429).
//
// `findDuplicateExpense` above is the EXACT hard guard that short-circuits a
// truly identical re-submit. It only catches byte-for-byte matches, so it
// misses near-duplicates the AI scanner routinely produces — e.g. the vendor
// reads as "Home Depot #234" one time and "Home Depot" the next, or the date
// slips by a day. The helpers below cross-reference a freshly scanned receipt
// against existing expenses in the same company and surface likely matches to
// the user for review BEFORE they save. This is deterministic (no AI call):
// exact amount + a small date window + normalized vendor/description
// similarity (or the same category) — instant, reliable, and free.
// ---------------------------------------------------------------------------

export interface DuplicateExpenseCandidate {
  id: number;
  jobId: number | null;
  jobTitle: string | null;
  date: string;
  amount: string;
  category: string;
  description: string;
  // 0..1 relevance so the caller can sort strongest matches first.
  score: number;
}

// Normalize a vendor/description string for fuzzy comparison: lowercase,
// strip anything that isn't a letter or digit down to a single space, then
// collapse + trim. "Home Depot #234" → "home depot 234"; "  HOME  depot " →
// "home depot". Keeping digits means store numbers still contribute a token
// without derailing a substring match against the plain name.
export function normalizeVendor(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

// Similarity score in [0,1] between two vendor/description strings.
//   1.0  identical after normalization
//   0.9  one fully contains the other (e.g. "home depot" ⊂ "home depot 234")
//   else Jaccard overlap of their word tokens (tokens shorter than 2 chars
//        are dropped so single-letter noise doesn't inflate the union).
export function expenseDescriptionSimilarity(a: string, b: string): number {
  const na = normalizeVendor(a);
  const nb = normalizeVendor(b);
  if (!na || !nb) return 0;
  if (na === nb) return 1;
  if (na.includes(nb) || nb.includes(na)) return 0.9;

  const tokensA = new Set(na.split(" ").filter((t) => t.length >= 2));
  const tokensB = new Set(nb.split(" ").filter((t) => t.length >= 2));
  if (tokensA.size === 0 || tokensB.size === 0) return 0;

  let intersection = 0;
  for (const t of tokensA) if (tokensB.has(t)) intersection++;
  const union = tokensA.size + tokensB.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

// Minimum description similarity that, on its own, marks a candidate as a
// likely duplicate. Below this we still keep the candidate if the category
// matches (a common real-world signal: same materials run, slightly
// different vendor text).
const DESC_SIMILARITY_THRESHOLD = 0.5;

// Real-world duplicate receipts often differ by a few cents (tax rounding,
// an added tip, or OCR drift on a re-scan), so requiring an exact amount
// match misses genuine duplicates. The candidate scan instead accepts any
// amount within the LARGER of a flat $0.50 or 1% of the amount — the flat
// floor keeps small receipts from being over-tightened, and the percentage
// scales the window up for large ones. Scoring still rewards an exact-amount
// match above a near-amount one (see scoreLikelyDuplicateExpense), mirroring
// how the exact-date bonus outranks a within-window date.
const AMOUNT_ABS_TOLERANCE = 0.5;
const AMOUNT_PCT_TOLERANCE = 0.01;

export function amountMatchTolerance(amount: number): number {
  return Math.max(AMOUNT_ABS_TOLERANCE, Math.abs(amount) * AMOUNT_PCT_TOLERANCE);
}

// Decide whether an existing expense row is a likely duplicate of the
// scanned receipt and, if so, compute its sort score. The row is assumed to
// have already passed the SQL pre-filter (same company + amount within the
// tolerance window + date within the window), so here we only apply the
// vendor/description-or-category gate. Returns `null` when the row is NOT a
// likely duplicate.
export function scoreLikelyDuplicateExpense(
  row: { date: string; amount: string; category: string; description: string },
  scanned: { date: string; amount: number; category: string; description: string },
): number | null {
  const descSim = expenseDescriptionSimilarity(scanned.description, row.description);
  const sameCategory =
    scanned.category.trim().toLowerCase() === row.category.trim().toLowerCase()
    && scanned.category.trim().length > 0;

  if (descSim < DESC_SIMILARITY_THRESHOLD && !sameCategory) return null;

  // Weight description similarity highest, then a same-category nudge, then a
  // small bonus each when the dates and amounts line up exactly (a near-miss
  // on either still counts, it just ranks a hair lower). Clamp to 1.
  const exactDate = row.date === scanned.date;
  const rowAmount = Number.parseFloat(row.amount);
  const exactAmount =
    Number.isFinite(rowAmount)
    && Number.isFinite(scanned.amount)
    && rowAmount.toFixed(2) === scanned.amount.toFixed(2);
  const score = Math.min(
    1,
    descSim * 0.6
      + (sameCategory ? 0.2 : 0)
      + (exactDate ? 0.1 : 0)
      + (exactAmount ? 0.1 : 0),
  );
  return score;
}

export async function findDuplicateExpenseCandidates(
  companyId: number,
  amount: number,
  date: string,
  category: string,
  description: string,
  opts: { dateWindowDays?: number; limit?: number } = {},
  dbOrTx: DbOrTx = db,
): Promise<DuplicateExpenseCandidate[]> {
  if (!Number.isFinite(amount)) return [];
  const trimmedDate = date.trim();
  if (!trimmedDate) return [];
  const normAmount = amount.toFixed(2);
  const amountTolerance = amountMatchTolerance(amount).toFixed(2);
  const windowDays = Math.max(0, Math.trunc(opts.dateWindowDays ?? 3));
  const limit = Math.max(1, Math.trunc(opts.limit ?? 5));

  // SQL pre-filter: same company, amount within the tolerance window, date
  // within ±windowDays. `date` is a text YYYY-MM-DD column; cast both sides to
  // `date` so Postgres does real calendar math (`date - int` subtracts days).
  // Amount is decimal(12,2) stored as text; compare numerically with an
  // absolute-difference window so a few-cents drift still surfaces. Join jobs
  // so the UI can tell the user which job each candidate is on.
  const rows = await dbOrTx
    .select({
      id: jobExpensesTable.id,
      jobId: jobExpensesTable.jobId,
      jobTitle: jobsTable.title,
      date: jobExpensesTable.date,
      amount: jobExpensesTable.amount,
      category: jobExpensesTable.category,
      description: jobExpensesTable.description,
    })
    .from(jobExpensesTable)
    .leftJoin(jobsTable, eq(jobExpensesTable.jobId, jobsTable.id))
    .where(and(
      eq(jobExpensesTable.companyId, companyId),
      sql`abs(${jobExpensesTable.amount}::numeric - ${normAmount}::numeric) <= ${amountTolerance}::numeric`,
      sql`${jobExpensesTable.date}::date BETWEEN (${trimmedDate}::date - ${windowDays}) AND (${trimmedDate}::date + ${windowDays})`,
    ));

  const scanned = { date: trimmedDate, amount, category, description };
  const candidates: DuplicateExpenseCandidate[] = [];
  for (const row of rows as Array<{
    id: number; jobId: number | null; jobTitle: string | null;
    date: string; amount: string; category: string; description: string;
  }>) {
    const score = scoreLikelyDuplicateExpense(
      { date: row.date, amount: row.amount, category: row.category, description: row.description },
      scanned,
    );
    if (score === null) continue;
    candidates.push({
      id: row.id,
      jobId: row.jobId,
      jobTitle: row.jobTitle ?? null,
      date: row.date,
      amount: row.amount,
      category: row.category,
      description: row.description,
      score,
    });
  }

  candidates.sort((a, b) => b.score - a.score);
  return candidates.slice(0, limit);
}

export async function findExistingClient(
  firstName: string,
  lastName: string,
  phone?: string | null,
  email?: string | null,
  companyId?: number,
  dbOrTx: DbOrTx = db,
): Promise<number | null> {
  const normPhone = normalizePhone(phone);
  const normEmail = normalizeEmail(email);

  if (!normPhone && !normEmail) return null;

  const companyCondition = companyId ? eq(clientsTable.companyId, companyId) : undefined;
  // Soft-deleted clients are intentionally excluded from dedup matches:
  // creating a new client whose details collide with a deleted one should
  // produce a fresh record rather than silently resurrecting the deleted
  // one with stale data.
  const notDeleted = sql`${clientsTable.deletedAt} IS NULL`;

  if (normEmail) {
    const emailCondition = sql`lower(trim(${clientsTable.email})) = ${normEmail}`;
    const where = companyCondition
      ? and(companyCondition, notDeleted, emailCondition)
      : and(notDeleted, emailCondition);
    const rows = await dbOrTx
      .select({ id: clientsTable.id })
      .from(clientsTable)
      .where(where)
      .limit(1);
    if (rows.length > 0) return rows[0].id;
  }

  if (normPhone) {
    const normName = normalizeName(firstName, lastName);
    const phoneCondition = sql`right(regexp_replace(${clientsTable.phone}, '[^0-9]', '', 'g'), 10) = ${normPhone}`;
    const nameCondition = sql`lower(regexp_replace(trim(${clientsTable.firstName} || ' ' || ${clientsTable.lastName}), '[[:space:]]+', ' ', 'g')) = ${normName}`;
    const where = companyCondition
      ? and(companyCondition, notDeleted, phoneCondition, nameCondition)
      : and(notDeleted, phoneCondition, nameCondition);
    const rows = await dbOrTx
      .select({ id: clientsTable.id })
      .from(clientsTable)
      .where(where)
      .limit(1);
    if (rows.length > 0) return rows[0].id;
  }

  return null;
}

export async function findExistingLead(
  firstName: string,
  lastName: string,
  phone?: string | null,
  email?: string | null,
  companyId?: number,
  dbOrTx: DbOrTx = db,
): Promise<number | null> {
  const normPhone = normalizePhone(phone);
  const normEmail = normalizeEmail(email);
  const nameKey = normalizeName(firstName, lastName);

  if (!nameKey || nameKey.length < 2) return null;

  const companyCondition = companyId ? eq(leadsTable.companyId, companyId) : undefined;
  const nameCondition = sql`lower(regexp_replace(trim(${leadsTable.firstName} || ' ' || ${leadsTable.lastName}), '[[:space:]]+', ' ', 'g')) = ${nameKey}`;
  // Never match a lead that has already been superseded — returning a
  // stale archived row would cause callers (POST /leads, from-quote)
  // to silently reuse it and resurrect the duplicate the supersede
  // pass just got rid of.
  const activeCondition = isNull(leadsTable.supersededByLeadId);

  if (normEmail) {
    const emailCondition = sql`lower(trim(${leadsTable.email})) = ${normEmail}`;
    const where = companyCondition
      ? and(companyCondition, activeCondition, emailCondition)
      : and(activeCondition, emailCondition);
    const rows = await dbOrTx
      .select({ id: leadsTable.id })
      .from(leadsTable)
      .where(where)
      .limit(1);
    if (rows.length > 0) return rows[0].id;
  }

  if (normPhone) {
    const phoneCondition = sql`right(regexp_replace(${leadsTable.phone}, '[^0-9]', '', 'g'), 10) = ${normPhone}`;
    const where = companyCondition
      ? and(companyCondition, activeCondition, phoneCondition, nameCondition)
      : and(activeCondition, phoneCondition, nameCondition);
    const rows = await dbOrTx
      .select({ id: leadsTable.id })
      .from(leadsTable)
      .where(where)
      .limit(1);
    if (rows.length > 0) return rows[0].id;
  }

  {
    const where = companyCondition
      ? and(companyCondition, activeCondition, nameCondition)
      : and(activeCondition, nameCondition);
    const rows = await dbOrTx
      .select({ id: leadsTable.id })
      .from(leadsTable)
      .where(where)
      .limit(1);
    if (rows.length > 0) return rows[0].id;
  }

  return null;
}

interface DedupResult {
  clientsMerged: number;
  leadsMerged: number;
  leadsSuperseded: number;
  docsRemoved: number;
  jobsMerged: number;
}

export async function deduplicateAll(companyId: number): Promise<DedupResult> {
  const result: DedupResult = { clientsMerged: 0, leadsMerged: 0, leadsSuperseded: 0, docsRemoved: 0, jobsMerged: 0 };

  result.clientsMerged = await deduplicateClients(companyId);
  result.leadsMerged = await deduplicateLeads(companyId);
  result.docsRemoved = await deduplicateDocuments(companyId);
  // Run job dedup AFTER client dedup so that duplicate clients have
  // already been collapsed into a single client row — otherwise two
  // jobs that look unique by clientId but share a real-world customer
  // would slip through this pass.
  result.jobsMerged = await deduplicateOpenJobsPerClient(companyId);
  // Mark older leads as superseded AFTER the destructive client/lead
  // merges have run — that way the supersede pass operates on the
  // collapsed canonical rows, not the raw duplicates that are about
  // to be deleted anyway.
  result.leadsSuperseded = await markSupersededLeadsByClient(companyId);

  return result;
}

export async function deduplicateAllCompanies(): Promise<DedupResult> {
  const companies = await db.select({ id: companiesTable.id }).from(companiesTable);
  const totals: DedupResult = { clientsMerged: 0, leadsMerged: 0, leadsSuperseded: 0, docsRemoved: 0, jobsMerged: 0 };
  for (const company of companies) {
    const r = await deduplicateAll(company.id);
    totals.clientsMerged += r.clientsMerged;
    totals.leadsMerged += r.leadsMerged;
    totals.leadsSuperseded += r.leadsSuperseded;
    totals.docsRemoved += r.docsRemoved;
    totals.jobsMerged += r.jobsMerged;
  }
  return totals;
}

async function deduplicateClients(companyId?: number): Promise<number> {
  // Skip soft-deleted clients — they are intentionally hidden from view
  // and shouldn't be merged into (or out of) live records.
  const notDeleted = sql`${clientsTable.deletedAt} IS NULL`;
  const conditions = companyId
    ? [eq(clientsTable.companyId, companyId), notDeleted]
    : [notDeleted];
  const allClients = await db.select().from(clientsTable).where(and(...conditions));
  if (allClients.length < 2) return 0;

  const groups = new Map<string, typeof allClients>();

  for (const client of allClients) {
    const normEmail = normalizeEmail(client.email);

    if (!normEmail) continue;

    const key = `email:${normEmail}`;

    let found = false;
    for (const [existingKey, group] of groups) {
      if (existingKey === key) {
        group.push(client);
        found = true;
        break;
      }
    }
    if (!found) groups.set(key, [client]);
  }

  let merged = 0;
  for (const [, group] of groups) {
    if (group.length < 2) continue;

    group.sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime());
    const keep = group[0];
    const dupes = group.slice(1);
    const dupeIds = dupes.map(d => d.id);

    await db.transaction(async (tx) => {
      for (const dupeId of dupeIds) {
        await tx.update(leadsTable).set({ convertedToClientId: keep.id }).where(eq(leadsTable.convertedToClientId, dupeId));
        await tx.update(estimatesTable).set({ clientId: keep.id }).where(eq(estimatesTable.clientId, dupeId));
        await tx.update(jobsTable).set({ clientId: keep.id }).where(eq(jobsTable.clientId, dupeId));
        await tx.update(invoicesTable).set({ clientId: keep.id }).where(eq(invoicesTable.clientId, dupeId));
        await tx.update(scheduleTable).set({ clientId: keep.id }).where(eq(scheduleTable.clientId, dupeId));
        await tx.delete(signingTokensTable).where(eq(signingTokensTable.clientId, dupeId));
      }

      await tx.delete(clientsTable).where(inArray(clientsTable.id, dupeIds));
    });
    merged += dupeIds.length;
    console.log(`[Dedup] Merged ${dupeIds.length} duplicate client(s) into client ${keep.id} (${keep.firstName} ${keep.lastName})`);
  }

  return merged;
}

// Exported for tests: the keep-winner ranking here is destructive (losers
// are DELETED), so the stage-weight regression coverage exercises this
// path directly.
export async function deduplicateLeads(companyId?: number): Promise<number> {
  const conditions = companyId ? [eq(leadsTable.companyId, companyId)] : [];
  const allLeads = conditions.length > 0
    ? await db.select().from(leadsTable).where(and(...conditions))
    : await db.select().from(leadsTable);
  if (allLeads.length < 2) return 0;

  const assignedIds = new Set<number>();
  const groups: (typeof allLeads)[] = [];

  function assignToGroup(lead: typeof allLeads[0], group: typeof allLeads) {
    if (!assignedIds.has(lead.id)) {
      assignedIds.add(lead.id);
      group.push(lead);
    }
  }

  for (const lead of allLeads) {
    if (assignedIds.has(lead.id)) continue;

    const name = normalizeName(lead.firstName, lead.lastName);
    const normEmail = normalizeEmail(lead.email);
    const normPhone = normalizePhone(lead.phone);

    const group: typeof allLeads = [];
    assignToGroup(lead, group);

    for (const other of allLeads) {
      if (assignedIds.has(other.id)) continue;
      const otherName = normalizeName(other.firstName, other.lastName);
      const otherEmail = normalizeEmail(other.email);
      const otherPhone = normalizePhone(other.phone);

      if (lead.rccNumber && lead.rccNumber === other.rccNumber) {
        assignToGroup(other, group);
      } else if (normEmail && otherEmail && normEmail === otherEmail) {
        assignToGroup(other, group);
      } else if (name && otherName && name === otherName) {
        assignToGroup(other, group);
      } else if (normPhone && otherPhone && normPhone === otherPhone && name && otherName && name === otherName) {
        assignToGroup(other, group);
      }
    }

    if (group.length > 1) groups.push(group);
  }

  let merged = 0;
  // Hard-dedup keep-winner ranking: most progressed lead survives (the
  // losers are DELETED). Like SUPERSEDE_STAGE_WEIGHT above, every stage
  // must be listed — "rtp" was once missing here, so a signed rtp lead
  // scored 0 and was deleted in favor of a fresh duplicate "new" lead.
  const stageWeight = { completed: 4, scheduled: 3, rtp: 2, new: 1 } as Record<string, number>;

  for (const group of groups) {
    group.sort((a, b) => {
      const wa = stageWeight[a.stage] || 0;
      const wb = stageWeight[b.stage] || 0;
      if (wa !== wb) return wb - wa;
      return new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime();
    });

    const keep = group[0];
    const dupes = group.slice(1);
    const dupeIds = dupes.map(d => d.id);

    await db.transaction(async (tx) => {
      await tx.update(leadAttachmentsTable).set({ leadId: keep.id }).where(inArray(leadAttachmentsTable.leadId, dupeIds));
      await tx.update(leadContractsTable).set({ leadId: keep.id }).where(inArray(leadContractsTable.leadId, dupeIds));
      await tx.update(signingTokensTable).set({ documentId: keep.id }).where(and(eq(signingTokensTable.documentType, "lead"), inArray(signingTokensTable.documentId, dupeIds)));
      await tx.update(notificationsTable).set({ relatedId: keep.id }).where(and(eq(notificationsTable.relatedType, "lead"), inArray(notificationsTable.relatedId, dupeIds)));
      await tx.delete(leadsTable).where(inArray(leadsTable.id, dupeIds));
    });
    merged += dupeIds.length;
    console.log(`[Dedup] Removed ${dupeIds.length} duplicate lead(s), kept lead ${keep.id} (${keep.firstName} ${keep.lastName}, stage=${keep.stage})`);
  }

  return merged;
}

async function deduplicateDocuments(companyId?: number): Promise<number> {
  // Find dupes in SQL using a ROW_NUMBER() window over
  // (company_id, job_id, file_name). The composite index
  // `job_documents_company_job_filename_idx` lets Postgres satisfy this from
  // the index without reading every row off the heap, which is what made the
  // previous in-Node grouping a scaling problem (one row per attachment).
  // We keep the lowest-id row per group as the canonical document.
  const partition = companyId
    ? sql`PARTITION BY ${jobDocumentsTable.jobId}, ${jobDocumentsTable.fileName}`
    : sql`PARTITION BY ${jobDocumentsTable.companyId}, ${jobDocumentsTable.jobId}, ${jobDocumentsTable.fileName}`;
  const where = companyId
    ? sql`WHERE ${jobDocumentsTable.companyId} = ${companyId}`
    : sql``;

  const rows = await db.execute<{ id: number }>(sql`
    SELECT id FROM (
      SELECT ${jobDocumentsTable.id} AS id,
             ROW_NUMBER() OVER (${partition} ORDER BY ${jobDocumentsTable.id}) AS rn
      FROM ${jobDocumentsTable}
      ${where}
    ) t
    WHERE rn > 1
  `);

  const dupeIds = (rows.rows ?? []).map((r) => Number(r.id));
  if (dupeIds.length === 0) return 0;

  await db.delete(jobDocumentsTable).where(inArray(jobDocumentsTable.id, dupeIds));
  console.log(`[Dedup] Removed ${dupeIds.length} duplicate document(s)`);
  return dupeIds.length;
}

// Collapse duplicate "open" jobs (status NOT IN completed/cancelled) for
// the same client into a single surviving job. Historical work — jobs
// the team already finished or explicitly cancelled — are intentionally
// left alone: those represent prior projects for repeat customers and
// merging them would destroy financial / operational history.
//
// Strategy: pick the most recently created open job as the keeper, then
// re-point any child rows (documents, photos, expenses, schedule, the
// estimate.jobId / invoice.jobId pointers) onto the keeper before
// deleting the duplicates. References are reassigned rather than deleted
// because the children — receipts, photos, scheduled visits — are real
// work product the user expects to find on the surviving card.
async function deduplicateOpenJobsPerClient(companyId?: number): Promise<number> {
  // Pre-filter at the DB so we only pull rows that can actually merge.
  // The composite index `jobs_company_client_status_idx` lets Postgres scan
  // by (company_id, client_id) and read `status` straight from the index,
  // so the inner aggregate doesn't have to touch the heap. Most clients
  // have a single open job, so the outer fetch returns very few rows in
  // practice — far fewer than the previous "load every job into Node" pass.
  const companyFilter = companyId
    ? sql`AND ${jobsTable.companyId} = ${companyId}`
    : sql``;

  const openJobs = await db
    .select()
    .from(jobsTable)
    .where(
      and(
        companyId ? eq(jobsTable.companyId, companyId) : undefined,
        sql`lower(${jobsTable.status}) NOT IN ('completed', 'cancelled')`,
        sql`${jobsTable.clientId} IS NOT NULL`,
        sql`(${jobsTable.companyId}, ${jobsTable.clientId}) IN (
          SELECT ${jobsTable.companyId}, ${jobsTable.clientId}
          FROM ${jobsTable}
          WHERE lower(${jobsTable.status}) NOT IN ('completed', 'cancelled')
            AND ${jobsTable.clientId} IS NOT NULL
            ${companyFilter}
          GROUP BY ${jobsTable.companyId}, ${jobsTable.clientId}
          HAVING COUNT(*) > 1
        )`,
      ),
    );
  if (openJobs.length < 2) return 0;

  const groups = new Map<string, typeof openJobs>();
  for (const job of openJobs) {
    if (job.clientId == null) continue;
    const key = `${job.companyId}:${job.clientId}`;
    const arr = groups.get(key);
    if (arr) arr.push(job);
    else groups.set(key, [job]);
  }

  let merged = 0;
  for (const [, group] of groups) {
    if (group.length < 2) continue;

    // Newest open job wins — it carries the most recent edits the user
    // is likely to be looking at on the Jobs page.
    group.sort((a, b) => {
      const ta = new Date(a.createdAt).getTime();
      const tb = new Date(b.createdAt).getTime();
      if (ta !== tb) return tb - ta;
      return b.id - a.id;
    });
    const keep = group[0];
    const dupes = group.slice(1);
    const dupeIds = dupes.map(d => d.id);

    // Re-point all child references onto the surviving job, then drop
    // the duplicate rows. job_photos/job_expenses/job_documents have
    // ON DELETE CASCADE, so reassigning them BEFORE the delete is what
    // protects them from being silently wiped. Wrap the whole merge in a
    // transaction so a failure midway can't leave child rows split between
    // the keeper and a since-deleted duplicate.
    await db.transaction(async (tx) => {
      await tx.update(jobDocumentsTable).set({ jobId: keep.id }).where(inArray(jobDocumentsTable.jobId, dupeIds));
      await tx.update(jobPhotosTable).set({ jobId: keep.id }).where(inArray(jobPhotosTable.jobId, dupeIds));
      await tx.update(jobExpensesTable).set({ jobId: keep.id }).where(inArray(jobExpensesTable.jobId, dupeIds));
      await tx.update(scheduleTable).set({ jobId: keep.id }).where(inArray(scheduleTable.jobId, dupeIds));
      await tx.update(estimatesTable).set({ jobId: keep.id }).where(inArray(estimatesTable.jobId, dupeIds));
      await tx.update(invoicesTable).set({ jobId: keep.id }).where(inArray(invoicesTable.jobId, dupeIds));

      await tx.delete(jobsTable).where(inArray(jobsTable.id, dupeIds));
    });
    merged += dupeIds.length;
    console.log(`[Dedup] Merged ${dupeIds.length} duplicate open job(s) into job ${keep.id} for client ${keep.clientId}`);
  }

  return merged;
}

// Resolve the canonical "winner" lead among a set of competing leads for
// the same client/contact, using SUPERSEDE_STAGE_WEIGHT (scheduled >
// rtp > completed > new) with a "newest createdAt wins" tiebreaker.
// Returns the index of the winner in the input array.
function pickSupersedeWinnerIndex(group: Lead[]): number {
  let winnerIdx = 0;
  for (let i = 1; i < group.length; i++) {
    const a = group[winnerIdx];
    const b = group[i];
    const wa = SUPERSEDE_STAGE_WEIGHT[a.stage] ?? 0;
    const wb = SUPERSEDE_STAGE_WEIGHT[b.stage] ?? 0;
    if (wb > wa) {
      winnerIdx = i;
      continue;
    }
    if (wb < wa) continue;
    // Same stage: newer createdAt wins so a freshly entered lead takes
    // over an older one for the same person. Fall back to higher id when
    // timestamps tie (test fixtures, identical clock ticks).
    const ta = new Date(a.createdAt).getTime();
    const tb = new Date(b.createdAt).getTime();
    if (tb > ta || (tb === ta && b.id > a.id)) {
      winnerIdx = i;
    }
  }
  return winnerIdx;
}

// Mark every lead in `losers` as superseded by `winnerId`. Skips rows
// that are already correctly marked so this is safely idempotent and
// won't churn updatedAt on every dedup pass. Returns the subset of
// `losers` that was actually updated this call — callers use that to
// emit a per-lead side effect (e.g. a "lead_superseded" notification)
// without re-firing it on every subsequent idempotent pass.
async function applySupersedeMarker(
  tx: DbOrTx,
  companyId: number,
  winnerId: number,
  losers: Lead[],
): Promise<Lead[]> {
  const needsUpdate = losers.filter((l) => l.supersededByLeadId !== winnerId);
  if (needsUpdate.length === 0) return [];
  const ids = needsUpdate.map((l) => l.id);
  const now = new Date();
  await tx
    .update(leadsTable)
    .set({ supersededByLeadId: winnerId, supersededAt: now, updatedAt: now })
    .where(and(eq(leadsTable.companyId, companyId), inArray(leadsTable.id, ids)));
  return needsUpdate;
}

// Called from the lead-create paths (POST /leads, POST /leads/from-quote)
// AFTER the new lead row has been inserted. Looks for any other active
// (non-superseded) leads in the same tenant that match this lead — by
// convertedToClientId, normalized email, or normalized phone+name — and
// either:
//   - marks them superseded by `newLead` (when the new lead "wins"
//     under SUPERSEDE_STAGE_WEIGHT), or
//   - marks `newLead` itself superseded by the existing winner (when
//     an in-progress scheduled/completed lead already exists for this
//     client and the new submission is just a re-quote / portal noise).
//
// Returns the count of leads marked superseded by this call.
export async function supersedeCompetingLeadsOnInsert(
  tx: DbOrTx,
  companyId: number,
  newLead: Lead,
): Promise<number> {
  const normEmail = normalizeEmail(newLead.email);
  const normPhone = normalizePhone(newLead.phone);
  const normName = normalizeName(newLead.firstName, newLead.lastName);

  const matchClauses = [] as ReturnType<typeof sql>[];
  if (newLead.convertedToClientId != null) {
    matchClauses.push(sql`${leadsTable.convertedToClientId} = ${newLead.convertedToClientId}`);
  }
  if (normEmail) {
    matchClauses.push(sql`lower(trim(${leadsTable.email})) = ${normEmail}`);
  }
  if (normPhone && normName) {
    matchClauses.push(sql`(right(regexp_replace(${leadsTable.phone}, '[^0-9]', '', 'g'), 10) = ${normPhone} AND lower(regexp_replace(trim(${leadsTable.firstName} || ' ' || ${leadsTable.lastName}), '[[:space:]]+', ' ', 'g')) = ${normName})`);
  }

  if (matchClauses.length === 0) return 0;

  // Two leads with DIFFERENT non-null rccNumbers represent two distinct
  // quotes / engagements (e.g. a repeat customer's second project) and
  // must NOT be collapsed — otherwise the freshly-published quote would
  // be auto-archived the moment it lands. When this new lead has its
  // own rccNumber, restrict candidates to those with the same rccNumber
  // or no rccNumber at all (legacy / non-quote rows).
  const rccGuard = newLead.rccNumber
    ? or(isNull(leadsTable.rccNumber), eq(leadsTable.rccNumber, newLead.rccNumber))
    : undefined;

  const competitors = await tx
    .select()
    .from(leadsTable)
    .where(and(
      eq(leadsTable.companyId, companyId),
      ne(leadsTable.id, newLead.id),
      isNull(leadsTable.supersededByLeadId),
      or(...matchClauses),
      ...(rccGuard ? [rccGuard] : []),
    ));

  if (competitors.length === 0) return 0;

  const group: Lead[] = [newLead, ...competitors];
  const winnerIdx = pickSupersedeWinnerIndex(group);
  const winner = group[winnerIdx];
  const losers = group.filter((_, i) => i !== winnerIdx);

  const updated = await applySupersedeMarker(tx, companyId, winner.id, losers);
  if (updated.length === 0) return 0;

  // Surface the auto-archive in the in-app notification feed so the
  // salesperson who was working the older lead finds out it was taken
  // over instead of silently disappearing from the pipeline. Only fires
  // for live POST/PUT events (this helper is only called from the
  // lead-write routes); the startup dedup pass calls
  // `applySupersedeMarker` directly and intentionally skips this so
  // a one-time backfill doesn't spam a wall of notifications.
  //
  // Notifications are company-scoped (the table has no per-user column),
  // so one row per superseded lead is created and every member of the
  // company sees it in the existing bell feed. The relatedId points at
  // the surviving "winner" lead so clicking the notification opens the
  // active card the user should now be working.
  //
  // The insert is wrapped in a Postgres SAVEPOINT (Drizzle's nested
  // `.transaction()` on a tx is implemented as SAVEPOINT / ROLLBACK TO
  // SAVEPOINT). A plain JS try/catch around `tx.insert(...)` would NOT
  // be enough: in Postgres, a failed statement inside a transaction
  // poisons the entire transaction (subsequent statements raise "current
  // transaction is aborted" until ROLLBACK), so even if we caught the
  // JS exception, the surrounding lead-write transaction would still
  // fail at COMMIT. The savepoint isolates the failure so the
  // notification truly is best-effort and can never abort the lead
  // POST/PUT/from-quote that triggered it.
  const winnerName = `${winner.firstName ?? ""} ${winner.lastName ?? ""}`.trim() || "this client";
  const stageLabel = winner.stage ? ` ${winner.stage}` : "";
  const rows = updated.map((lead) => {
    const loserName = `${lead.firstName ?? ""} ${lead.lastName ?? ""}`.trim() || `lead #${lead.id}`;
    return {
      companyId,
      type: "lead_superseded",
      title: `Lead auto-archived: ${loserName}`,
      message: `A newer${stageLabel} lead for ${winnerName} took over. Tap to open the active lead.`,
      relatedType: "lead",
      relatedId: winner.id,
    };
  });
  try {
    // Both `db.transaction(cb)` and `tx.transaction(cb)` are valid:
    // when called on the top-level `db` it opens a fresh transaction,
    // when called on an existing tx it issues a SAVEPOINT. Either way,
    // a failure here rolls back ONLY the notification insert and the
    // outer lead-write transaction (if any) keeps going.
    await tx.transaction(async (sp) => {
      await sp.insert(notificationsTable).values(rows);
    });
  } catch (notifyErr) {
    console.error("[Dedup] Failed to create lead_superseded notification:", notifyErr);
  }

  return updated.length;
}

// Startup pass: groups every active lead by client and applies the same
// supersede rule across the whole table. Runs after deduplicateLeads so
// any true duplicates are already merged — this pass only collapses
// leads that legitimately belong to the same client (e.g. a New lead
// hanging out next to a Scheduled lead for the same person) without
// destroying the row.
async function markSupersededLeadsByClient(companyId?: number): Promise<number> {
  const conditions = companyId
    ? [eq(leadsTable.companyId, companyId), isNull(leadsTable.supersededByLeadId)]
    : [isNull(leadsTable.supersededByLeadId)];
  const allLeads = await db.select().from(leadsTable).where(and(...conditions));
  if (allLeads.length < 2) return 0;

  // Bucket by (companyId, convertedToClientId, rccNumber). Leads without
  // a client pointer are intentionally skipped here — those are handled
  // at insert time by supersedeCompetingLeadsOnInsert via contact-info
  // matching.
  //
  // The rccNumber is part of the key because two leads for the same
  // client with DIFFERENT non-null rccNumbers represent two distinct
  // quotes / engagements (e.g. a repeat customer's second project) and
  // must NOT be collapsed. Leads with no rccNumber (legacy / non-quote
  // rows) share a single "no-rcc" bucket per client so the original
  // dedup still applies to them.
  const groups = new Map<string, Lead[]>();
  for (const lead of allLeads) {
    if (lead.convertedToClientId == null) continue;
    const rccBucket = lead.rccNumber ?? "_none_";
    const key = `${lead.companyId}:${lead.convertedToClientId}:${rccBucket}`;
    const arr = groups.get(key);
    if (arr) arr.push(lead);
    else groups.set(key, [lead]);
  }

  let superseded = 0;
  for (const [key, group] of groups) {
    if (group.length < 2) continue;
    const winnerIdx = pickSupersedeWinnerIndex(group);
    const winner = group[winnerIdx];
    const losers = group.filter((_, i) => i !== winnerIdx);
    // Startup pass: deliberately skips the lead_superseded notification
    // path inside supersedeCompetingLeadsOnInsert by calling the marker
    // directly. This is the one-time backfill — firing a notification
    // for every historical archive would flood the bell feed.
    const marked = (await applySupersedeMarker(db, group[0].companyId, winner.id, losers)).length;
    if (marked > 0) {
      console.log(`[Dedup] Superseded ${marked} older lead(s) for client group ${key}, winner=${winner.id} (stage=${winner.stage})`);
    }
    superseded += marked;
  }
  return superseded;
}
