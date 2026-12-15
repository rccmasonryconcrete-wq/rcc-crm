import { db, leadsTable, notificationsTable, estimatesTable, clientsTable, jobsTable } from "@workspace/db";
import { and, eq, inArray, isNull, or, sql } from "drizzle-orm";

type Database = typeof db;
type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];
export type DbOrTx = Database | Transaction;

// The minimal estimate shape the lead-advance logic needs. Both the public
// signing-link flow and the in-app signature-pad save have the full
// estimate row; the backfill loads exactly these columns.
export interface SignedEstimateRef {
  id: number;
  companyId: number;
  estimateNumber: string | null;
  clientId: number | null;
}

// The signing client's contact info, used only for the email/phone
// fallback tier. Optional — the rcc-number and client-id tiers don't need
// it.
export interface SignedClientRef {
  email?: string | null;
  phone?: string | null;
}

// Result of the read-only matcher. `moveLeadIds` is the exact set the
// advance step would flip to "scheduled": every rcc match, or the single
// fallback match, or [] when nothing matched or the fallback was ambiguous.
export interface SignedLeadMatch {
  tier: "rcc" | "client" | "contact" | null;
  moveLeadIds: number[];
  ambiguous: boolean;
  // Number of fallback candidates found (used for the ambiguous message and
  // for backfill reporting). For the rcc tier this equals moveLeadIds.length.
  candidateCount: number;
}

export interface AdvanceSignedLeadResult {
  movedCount: number;
  movedLeadIds: number[];
  ambiguous: boolean;
  ambiguousCount: number;
  matchedTier: "rcc" | "client" | "contact" | null;
}

// Read-only matcher shared by the live advance and the backfill's dry-run
// preview, so the preview can never drift from what apply actually does.
//
// Tiered, deliberately conservative matching:
//   1. PRECISE (rcc): leads whose rcc_number === estimate.estimateNumber.
//      These were created together with the quote, so the link is
//      unambiguous — every matching "new" lead is returned.
//   2. FALLBACK by client id: leads already pointed at this estimate's
//      client via converted_to_client_id. Only used when the precise tier
//      found nothing.
//   3. FALLBACK by contact: a "new" lead matched to the signing client by
//      normalized email or phone, for leads never linked at creation time.
//      Only active (non-superseded) leads are considered.
// For tiers 2 and 3, exactly one match is movable; >1 match is ambiguous
// (moveLeadIds stays empty, `ambiguous` is true). Only "new" leads are ever
// considered, so an estimate whose lead already moved to scheduled/completed
// matches nothing — making the advance a no-op.
export async function findSignedLeadMatch(
  estimate: SignedEstimateRef,
  client: SignedClientRef | null | undefined,
  executor: DbOrTx = db,
): Promise<SignedLeadMatch> {
  // Tier 1: precise rcc-number match — every "new" lead linked to this
  // estimate by its number is movable.
  if (estimate.estimateNumber) {
    const rows = await executor
      .select({ id: leadsTable.id })
      .from(leadsTable)
      .where(
        and(
          eq(leadsTable.companyId, estimate.companyId),
          eq(leadsTable.stage, "new"),
          eq(leadsTable.rccNumber, estimate.estimateNumber),
        ),
      );
    if (rows.length > 0) {
      const ids = rows.map((r) => r.id);
      return { tier: "rcc", moveLeadIds: ids, ambiguous: false, candidateCount: ids.length };
    }
  }

  if (estimate.clientId) {
    // Tier 2: leads already pointed at this estimate's client.
    let candidateIds = (
      await executor
        .select({ id: leadsTable.id })
        .from(leadsTable)
        .where(
          and(
            eq(leadsTable.companyId, estimate.companyId),
            eq(leadsTable.stage, "new"),
            eq(leadsTable.convertedToClientId, estimate.clientId),
          ),
        )
    ).map((r) => r.id);
    let tier: "client" | "contact" = "client";

    // Tier 3: nothing matched by client id — fall back to matching a
    // "new" lead to the signing client by normalized email or phone.
    if (candidateIds.length === 0) {
      const email = (client?.email || "").trim().toLowerCase();
      const phone10 = (client?.phone || "").replace(/[^0-9]/g, "").slice(-10);
      const matchConds = [];
      if (email) {
        matchConds.push(sql`lower(trim(${leadsTable.email})) = ${email}`);
      }
      if (phone10.length === 10) {
        matchConds.push(
          sql`right(regexp_replace(${leadsTable.phone}, '[^0-9]', '', 'g'), 10) = ${phone10}`,
        );
      }
      if (matchConds.length > 0) {
        candidateIds = (
          await executor
            .select({ id: leadsTable.id })
            .from(leadsTable)
            .where(
              and(
                eq(leadsTable.companyId, estimate.companyId),
                eq(leadsTable.stage, "new"),
                isNull(leadsTable.supersededByLeadId),
                or(...matchConds),
              ),
            )
        ).map((r) => r.id);
        tier = "contact";
      }
    }

    if (candidateIds.length === 1) {
      return { tier, moveLeadIds: [candidateIds[0]], ambiguous: false, candidateCount: 1 };
    }
    if (candidateIds.length > 1) {
      return { tier, moveLeadIds: [], ambiguous: true, candidateCount: candidateIds.length };
    }
  }

  return { tier: null, moveLeadIds: [], ambiguous: false, candidateCount: 0 };
}

// Shared "move the matching `new` lead to `scheduled` once a quote is
// signed" logic. Two entry points run this so they behave identically:
//   - POST /signing/:token/submit (public signing-link flow)
//   - PUT  /estimates/:id         (in-app View Quote signature pad)
// and the admin backfill reuses the same matching for the one-time repair.
//
// When the fallback tier matches multiple "new" leads it skips the move and
// raises a `lead_advance_ambiguous` notification rather than guessing.
//
// Wrapped in try/catch so a lead-update failure can never break the signing
// save that calls it.
export async function advanceSignedLead(
  estimate: SignedEstimateRef,
  client: SignedClientRef | null | undefined,
  executor: DbOrTx = db,
): Promise<AdvanceSignedLeadResult> {
  const result: AdvanceSignedLeadResult = {
    movedCount: 0,
    movedLeadIds: [],
    ambiguous: false,
    ambiguousCount: 0,
    matchedTier: null,
  };

  try {
    const match = await findSignedLeadMatch(estimate, client, executor);
    result.matchedTier = match.tier;

    if (match.moveLeadIds.length > 0) {
      await executor
        .update(leadsTable)
        .set({
          stage: "rtp",
          rtpEnteredAt: new Date(),
          updatedAt: new Date(),
          // Link the moved lead to the signed quote's client so the RTP
          // checklist has a client to hang a job off of. Tier-1 (rcc) matches
          // are frequently still unconverted at signing time; without this the
          // downstream ensureJobForLead() would no-op and the lead would never
          // surface on the RTP page. COALESCE so we never clobber a lead that
          // was already pointed at a (possibly different) client.
          ...(estimate.clientId != null
            ? {
                convertedToClientId: sql`COALESCE(${leadsTable.convertedToClientId}, ${estimate.clientId})`,
              }
            : {}),
        })
        .where(
          and(
            eq(leadsTable.companyId, estimate.companyId),
            eq(leadsTable.stage, "new"),
            inArray(leadsTable.id, match.moveLeadIds),
          ),
        );
      result.movedCount = match.moveLeadIds.length;
      result.movedLeadIds = match.moveLeadIds;
      // A lead entering RTP needs a job row so its checklist data (deposit
      // link, permit flags, deposit, start date) has somewhere to live. Create
      // one per moved lead — idempotent (dedups by client), and isolated so a
      // job-creation failure never breaks the signing save.
      for (const leadId of match.moveLeadIds) {
        try {
          await ensureJobForLead(estimate.companyId, leadId, executor);
        } catch (jobErr) {
          console.error(
            `[advanceSignedLead] Failed to ensure job for lead ${leadId}:`,
            jobErr,
          );
        }
      }
      console.log(
        `[advanceSignedLead] Moved ${result.movedCount} lead(s) to "rtp" after estimate ${estimate.id} was signed`,
      );
    } else if (match.ambiguous) {
      // The signed estimate matches multiple "new" leads for this client
      // and we cannot safely guess which project it belongs to. Surface it
      // as a user-visible notification so a human moves the right one.
      result.ambiguous = true;
      result.ambiguousCount = match.candidateCount;
      try {
        const numberLabel = estimate.estimateNumber || `#${estimate.id}`;
        await executor.insert(notificationsTable).values({
          companyId: estimate.companyId,
          type: "lead_advance_ambiguous",
          title: `Quote ${numberLabel} signed — pick which lead to proceed`,
          message: `${match.candidateCount} "new" leads match this client. Open Leads and move the correct one to RTP.`,
          relatedType: "estimate",
          relatedId: estimate.id,
        });
      } catch (notifyErr) {
        console.error("Failed to create lead-ambiguous notification:", notifyErr);
      }
      console.log(
        `[advanceSignedLead] Skipped fallback lead move for estimate ${estimate.id}: client ${estimate.clientId} has ${match.candidateCount} "new" leads — ambiguous, notified user`,
      );
    }
  } catch (leadErr) {
    console.error("Failed to update lead stage after signing:", leadErr);
  }

  return result;
}

// Ensure a job row exists for a lead that has entered the RTP pipeline. The
// job is what the RTP checklist (deposit link, permit flags, deposit, start
// date) hangs off of, and it's also the row the calendar shows once the lead
// is scheduled. Idempotent: dedups by client (mirrors POST /jobs/from-lead)
// so calling it repeatedly never spawns duplicate jobs. No-op when the lead
// hasn't been converted to a client yet (the jobs table requires a clientId).
export async function ensureJobForLead(
  companyId: number,
  leadId: number,
  executor: DbOrTx = db,
): Promise<void> {
  const [lead] = await executor
    .select({
      id: leadsTable.id,
      firstName: leadsTable.firstName,
      lastName: leadsTable.lastName,
      rccNumber: leadsTable.rccNumber,
      address: leadsTable.address,
      notes: leadsTable.notes,
      convertedToClientId: leadsTable.convertedToClientId,
    })
    .from(leadsTable)
    .where(and(eq(leadsTable.id, leadId), eq(leadsTable.companyId, companyId)))
    .limit(1);
  if (!lead || !lead.convertedToClientId) return;

  const [existing] = await executor
    .select({ id: jobsTable.id })
    .from(jobsTable)
    .where(
      and(
        eq(jobsTable.clientId, lead.convertedToClientId),
        eq(jobsTable.companyId, companyId),
        // Mirror the scheduled-transition reuse rule: a finished/cancelled job
        // is not the live job for this client, so a repeat customer entering
        // RTP again still gets a fresh job to carry the new checklist.
        sql`${jobsTable.status} NOT IN ('completed', 'cancelled')`,
      ),
    )
    .limit(1);
  if (existing) return;

  const title = lead.rccNumber
    ? `RCC #${lead.rccNumber} — ${lead.firstName} ${lead.lastName}`.trim()
    : `${lead.firstName} ${lead.lastName}`.trim() || `Lead #${lead.id}`;

  await executor.insert(jobsTable).values({
    companyId,
    clientId: lead.convertedToClientId,
    title,
    status: "scheduled",
    jobType: "concrete",
    address: lead.address ?? null,
    description: lead.notes ?? null,
    startDate: null,
  } as typeof jobsTable.$inferInsert);
}

// One-time repair for quotes a customer signed *in the app* (View Quote
// signature pad) before the in-app save path advanced the linked lead. Those
// estimates carry a non-empty `clientSignature` in their quote-data notes but
// their lead is still stuck in "New Leads", invisible on Scheduled Leads.
//
// Scans every signed estimate across all companies and runs the SAME matching
// the live signing flows use (advanceSignedLead): the rcc-number / client-id /
// email-phone tiers, the ">1 fallback match is ambiguous → skip + notify"
// guard, and the "only `new` leads are touched" rule. Idempotent — a lead that
// already moved past "new" matches nothing, so re-running is a safe no-op.
//
// This mirrors the admin "Repair in-app signed quotes" endpoint so the same
// repair runs automatically on deploy without anyone clicking a button.
export async function backfillInappSignedStuckLeads(): Promise<void> {
  try {
    // Cheap LIKE narrow, then confirm by parsing the JSON so a note that
    // merely mentions the word can't slip through.
    const candidates = await db
      .select({
        id: estimatesTable.id,
        estimateNumber: estimatesTable.estimateNumber,
        clientId: estimatesTable.clientId,
        companyId: estimatesTable.companyId,
        notes: estimatesTable.notes,
      })
      .from(estimatesTable)
      .where(sql`${estimatesTable.notes} LIKE '%"clientSignature"%'`);

    let moved = 0;
    let ambiguous = 0;

    for (const est of candidates) {
      let hasClientSig = false;
      try {
        const meta = typeof est.notes === "string" ? JSON.parse(est.notes) : null;
        hasClientSig =
          !!meta &&
          typeof meta.clientSignature === "string" &&
          meta.clientSignature.length > 0;
      } catch {}
      if (!hasClientSig) continue;

      // Contact info for the email/phone fallback tier.
      let client: { email: string | null; phone: string | null } | null = null;
      if (est.clientId) {
        const [c] = await db
          .select({ email: clientsTable.email, phone: clientsTable.phone })
          .from(clientsTable)
          .where(
            and(
              eq(clientsTable.id, est.clientId),
              eq(clientsTable.companyId, est.companyId),
            ),
          );
        client = c ?? null;
      }

      const r = await advanceSignedLead(
        {
          id: est.id,
          companyId: est.companyId,
          estimateNumber: est.estimateNumber,
          clientId: est.clientId,
        },
        client,
        db,
      );
      moved += r.movedCount;
      if (r.ambiguous) ambiguous += 1;
    }

    if (moved > 0 || ambiguous > 0) {
      console.log(
        `[Backfill] In-app signed stuck leads: moved ${moved} lead(s) to "scheduled"${
          ambiguous > 0 ? `, ${ambiguous} ambiguous (skipped + flagged)` : ""
        }`,
      );
    }
  } catch (err) {
    // Re-throw so runOnce() does NOT record this one-time repair as complete
    // on a top-level failure (e.g. the candidate/client query) — leaving it
    // to retry on the next boot. Per-lead failures are already isolated inside
    // advanceSignedLead(), so a single bad row never reaches here.
    console.error("[Backfill] Failed to backfill in-app signed stuck leads:", err);
    throw err;
  }
}
