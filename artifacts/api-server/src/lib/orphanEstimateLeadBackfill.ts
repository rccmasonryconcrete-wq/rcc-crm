import { db, estimatesTable, clientsTable, leadsTable, invoicesTable } from "@workspace/db";
import { eq, and } from "drizzle-orm";
import { hasLeadDeletionTombstone } from "./leadTombstones";

// Repair sweep: recreate a lead for any published (non-draft) estimate that
// has no matching lead row — a quote should always be visible somewhere in
// the pipeline. Lives in its own module (rather than index.ts) so tests can
// exercise it without booting the server.
//
// Deletion tombstones outrank this repair: when an admin intentionally
// deletes a lead, its identity is recorded in lead_deletion_tombstones and
// any estimate matching that tombstone is skipped here forever. Without
// that check, deleting a lead that still has a non-draft quote would be
// undone on the next restart (the "Hamid keeps coming back" bug).
export async function backfillLeadsForOrphanedEstimates() {
  const allEstimates = await db.select().from(estimatesTable);
  let created = 0;
  for (const est of allEstimates) {
    if (!est.estimateNumber || est.companyId == null) continue;
    // Skip any estimate that has not yet been published (status === "draft"),
    // regardless of whether it originated from a customer-form submission or
    // was created directly by an admin. Drafts wait in the dashboard's Drafts
    // section until an admin explicitly publishes them, so they should never
    // be backfilled into the New Leads pipeline.
    if (est.status === "draft") continue;

    const [existingLead] = await db.select({ id: leadsTable.id }).from(leadsTable)
      .where(and(
        eq(leadsTable.rccNumber, est.estimateNumber),
        eq(leadsTable.companyId, est.companyId),
      ));
    if (existingLead) continue;

    const [existingInvoice] = await db.select({ id: invoicesTable.id }).from(invoicesTable)
      .where(and(
        eq(invoicesTable.estimateId, est.id),
        eq(invoicesTable.companyId, est.companyId),
      ));
    if (existingInvoice) continue;

    let isCustomerRequest = false;
    let quoteData: Record<string, unknown> = {};
    try {
      const parsed = typeof est.notes === "string" ? JSON.parse(est.notes) : null;
      if (parsed && parsed._customerRequest) isCustomerRequest = true;
      if (parsed && parsed._quoteData) quoteData = parsed;
    } catch {}
    // Skip customer-form submissions that have already been published (status
    // is now "pending"), which is why they passed the draft check above.
    // These are tracked through the customer-request flow rather than the
    // standard New Leads pipeline, so they should not be backfilled here.
    if (isCustomerRequest) continue;

    let firstName = "";
    let lastName = "";
    let email: string | null = null;
    let phone: string | null = null;
    let address: string | null = null;
    let company: string | null = null;
    let leadNotes: string | null = null;

    if (est.clientId) {
      const [client] = await db.select().from(clientsTable).where(eq(clientsTable.id, est.clientId));
      if (client) {
        firstName = client.firstName;
        lastName = client.lastName;
        email = client.email || null;
        phone = client.phone || null;
        address = client.address || null;
        company = client.company || null;
      }
    }

    if (!firstName && typeof quoteData.clientName === "string") {
      const parts = quoteData.clientName.trim().split(/\s+/);
      firstName = parts[0] || "";
      lastName = parts.slice(1).join(" ") || "";
    }
    if (!email && typeof quoteData.clientEmail === "string") email = quoteData.clientEmail || null;
    if (!phone && typeof quoteData.clientPhone === "string") phone = quoteData.clientPhone || null;
    if (!address && typeof quoteData.clientAddress === "string") address = quoteData.clientAddress || null;
    if (typeof quoteData.scopeOfWork === "string" && quoteData.scopeOfWork) leadNotes = quoteData.scopeOfWork;

    if (!firstName) {
      firstName = est.title || "Unknown";
      lastName = lastName || "";
    }

    // Deletion tombstone check — done AFTER the contact info is assembled so
    // the email/phone fallback keys can participate in the match, and after
    // the cheap skips above so we don't query tombstones for every estimate.
    // An intentional deletion outranks the repair: skip, never recreate.
    const tombstoned = await hasLeadDeletionTombstone(est.companyId, {
      rccNumber: est.estimateNumber,
      clientId: est.clientId ?? null,
      email,
      phone,
    });
    if (tombstoned) continue;

    const autoRemoveAt = new Date();
    autoRemoveAt.setDate(autoRemoveAt.getDate() + 30);

    await db.insert(leadsTable).values({
      firstName,
      lastName,
      email,
      phone,
      address,
      company,
      notes: leadNotes,
      stage: "new",
      rccNumber: est.estimateNumber,
      convertedToClientId: est.clientId ?? null,
      companyId: est.companyId,
      autoRemoveAt,
      estimatedValue: est.total ? String(est.total) : null,
    });
    created++;
  }
  if (created > 0) {
    console.log(`[Backfill] Created ${created} lead(s) for orphaned estimates`);
  }
}
