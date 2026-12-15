import { Router, type IRouter } from "express";
import { db, clientsTable, jobsTable, leadsTable, estimatesTable, type Client } from "@workspace/db";
import { eq, ilike, or, sql, and, inArray, isNull, isNotNull } from "drizzle-orm";
import { randomBytes } from "crypto";
import { z } from "zod";
import { CreateClientBody, UpdateClientBody } from "@workspace/api-zod";
import { findExistingClient, acquireClientDedupLock } from "../lib/dedup";
import { validateBody } from "../lib/validateBody";
import { readIdempotencyKey, isIdempotencyKeyConflict } from "../lib/idempotency";
import { handleClientEmailAdded } from "./reminders";
import { handleClientEmailAddedForInvoices } from "../lib/unpaidInvoiceAlerts";

// Schema for routes that take no body (e.g. POST /clients/:id/portal-token).
// Coerce undefined → {} so callers can omit the request body entirely
// (express.json() also leaves req.body as {} when no body is sent), and
// reject any unexpected fields so we don't silently accept misshapen
// requests just because the route happens to ignore them.
const EmptyBody = z.preprocess((v) => v ?? {}, z.object({}).strict());

type FormatClientInput = Pick<
  Client,
  | "id"
  | "firstName"
  | "lastName"
  | "company"
  | "email"
  | "phone"
  | "address"
  | "city"
  | "state"
  | "zip"
  | "notes"
  | "status"
  | "portalToken"
  | "createdAt"
  | "updatedAt"
  | "deletedAt"
> & {
  jobCount: number | null;
  totalJobValue: number | null;
  jobs?: ClientJobSummary[];
};

interface ClientJobSummary {
  id: number;
  title: string;
  status: string;
  rccNumber: string | null;
}

// For each client in the supplied list, fetch their jobs (id/title/status)
// and the RCC# from the originating lead (matched by client + synthesized
// job title — see leads.ts where "${projectType ?? 'Project'} - ${first}
// ${last}" is the canonical title for converted leads). When no exact title
// match is found, fall back to the most recent lead's RCC# so the badge
// still resolves. Returns a map keyed by clientId.
async function fetchJobsForClients(
  companyId: number,
  clientIds: number[],
): Promise<Map<number, ClientJobSummary[]>> {
  const out = new Map<number, ClientJobSummary[]>();
  if (clientIds.length === 0) return out;

  // Only return "open" jobs (anything that isn't completed or
  // cancelled). The Clients page badge list is a "what's currently
  // going on with this client" signal, not a complete job history.
  const [jobs, leads] = await Promise.all([
    db
      .select({
        id: jobsTable.id,
        clientId: jobsTable.clientId,
        title: jobsTable.title,
        status: jobsTable.status,
      })
      .from(jobsTable)
      .where(
        and(
          eq(jobsTable.companyId, companyId),
          inArray(jobsTable.clientId, clientIds),
          sql`${jobsTable.status} NOT IN ('completed', 'cancelled')`,
        ),
      )
      .orderBy(sql`${jobsTable.id} desc`),
    db
      .select({
        id: leadsTable.id,
        clientId: leadsTable.convertedToClientId,
        rccNumber: leadsTable.rccNumber,
        firstName: leadsTable.firstName,
        lastName: leadsTable.lastName,
        projectType: leadsTable.projectType,
      })
      .from(leadsTable)
      .where(
        and(
          eq(leadsTable.companyId, companyId),
          inArray(leadsTable.convertedToClientId, clientIds),
          isNotNull(leadsTable.rccNumber),
          // Skip superseded leads when deriving RCC# badges so renamed /
          // de-duped lead history can't poison the badge mapping with a
          // stale tracking number.
          isNull(leadsTable.supersededByLeadId),
        ),
      )
      .orderBy(sql`${leadsTable.id} desc`),
  ]);

  // Build per-client lookup: explicit title→rcc map plus fallback rcc.
  const byClient = new Map<number, { byTitle: Map<string, string>; fallback: string | null }>();
  for (const l of leads) {
    if (l.clientId == null || !l.rccNumber) continue;
    const synthTitle = `${l.projectType ?? "Project"} - ${l.firstName} ${l.lastName}`;
    let entry = byClient.get(l.clientId);
    if (!entry) {
      entry = { byTitle: new Map(), fallback: null };
      byClient.set(l.clientId, entry);
    }
    if (!entry.byTitle.has(synthTitle)) entry.byTitle.set(synthTitle, l.rccNumber);
    // Leads are ordered id desc, so the first one we see per client is
    // the most recent — use it as the fallback.
    if (entry.fallback === null) entry.fallback = l.rccNumber;
  }

  // Cap per client at 10 most-recent open jobs to bound the payload.
  const capped = new Map<number, typeof jobs>();
  for (const j of jobs) {
    const arr = capped.get(j.clientId) ?? [];
    if (arr.length < 10) {
      arr.push(j);
      capped.set(j.clientId, arr);
    }
  }

  // Collect job ids that need an estimate-number fallback (no matching lead).
  const estimateFallbackJobIds: number[] = [];
  for (const arr of capped.values()) {
    for (const j of arr) {
      const entry = byClient.get(j.clientId);
      // We need an estimate fallback whenever we don't have an exact
      // title→RCC match for this specific job. The per-client "latest
      // lead RCC" is only used as a last resort, after estimates.
      const exactRcc = entry?.byTitle.get(j.title) ?? null;
      if (exactRcc === null) estimateFallbackJobIds.push(j.id);
    }
  }

  // Look up the most-recent estimate number per job for the fallback
  // group only. Scoped by companyId for tenant safety even though jobId
  // is already unique across the table.
  const estimateByJob = new Map<number, string>();
  if (estimateFallbackJobIds.length > 0) {
    const rows = await db
      .select({
        jobId: estimatesTable.jobId,
        estimateNumber: estimatesTable.estimateNumber,
        id: estimatesTable.id,
      })
      .from(estimatesTable)
      .where(
        and(
          eq(estimatesTable.companyId, companyId),
          inArray(estimatesTable.jobId, estimateFallbackJobIds),
        ),
      )
      .orderBy(sql`${estimatesTable.id} desc`);
    for (const r of rows) {
      if (r.jobId == null) continue;
      if (!estimateByJob.has(r.jobId)) estimateByJob.set(r.jobId, r.estimateNumber);
    }
  }

  for (const [clientId, arr] of capped.entries()) {
    const entry = byClient.get(clientId);
    // Push back in id-asc order so the badge row reads oldest → newest.
    const sorted = [...arr].sort((a, b) => a.id - b.id);
    out.set(
      clientId,
      sorted.map((j) => ({
        id: j.id,
        title: j.title,
        status: j.status,
        rccNumber:
          entry?.byTitle.get(j.title) ?? estimateByJob.get(j.id) ?? entry?.fallback ?? null,
      })),
    );
  }

  return out;
}

function generatePortalToken() {
  return randomBytes(16).toString("hex");
}

const router: IRouter = Router();

router.get("/clients", async (req, res) => {
  try {
    const companyId = req.user?.companyId;
    if (!companyId) return void res.status(401).json({ error: "No company context" });

    const { search, status, includeDeleted } = req.query as { search?: string; status?: string; includeDeleted?: string };

    // Soft-deleted clients are hidden from the default list. Pass
    // ?includeDeleted=1 to return everything (active + deleted), or
    // ?includeDeleted=only to return only the soft-deleted ones, which is
    // what the admin "Deleted clients" view uses to find rows to restore.
    const includeDeletedMode =
      includeDeleted === "only" ? "only"
      : includeDeleted === "1" || includeDeleted === "true" ? "all"
      : "active";
    const deletedFilter =
      includeDeletedMode === "only" ? isNotNull(clientsTable.deletedAt)
      : includeDeletedMode === "all" ? undefined
      : isNull(clientsTable.deletedAt);

    let query = db
      .select({
        id: clientsTable.id,
        firstName: clientsTable.firstName,
        lastName: clientsTable.lastName,
        company: clientsTable.company,
        email: clientsTable.email,
        phone: clientsTable.phone,
        address: clientsTable.address,
        city: clientsTable.city,
        state: clientsTable.state,
        zip: clientsTable.zip,
        notes: clientsTable.notes,
        status: clientsTable.status,
        portalToken: clientsTable.portalToken,
        createdAt: clientsTable.createdAt,
        updatedAt: clientsTable.updatedAt,
        deletedAt: clientsTable.deletedAt,
        jobCount: sql<number>`count(${jobsTable.id})`.as("job_count"),
        totalJobValue: sql<number>`coalesce(sum(${jobsTable.totalValue}::numeric), 0)`.as("total_job_value"),
      })
      .from(clientsTable)
      .leftJoin(jobsTable, and(eq(jobsTable.clientId, clientsTable.id), eq(jobsTable.companyId, companyId)))
      .where(and(eq(clientsTable.companyId, companyId), deletedFilter))
      .groupBy(clientsTable.id)
      .$dynamic();

    let searchCondition: ReturnType<typeof or> | undefined;
    if (search) {
      // Look up clients linked to a lead whose RCC# matches the search.
      // We strip non-alphanumerics so users can type "RCC#4391", "rcc 4391",
      // or "4391" interchangeably.
      const normalized = search.replace(/[^a-zA-Z0-9]/g, "");
      const rccLeadClientIds = normalized
        ? (
            await db
              .select({ clientId: leadsTable.convertedToClientId })
              .from(leadsTable)
              .where(
                and(
                  eq(leadsTable.companyId, companyId),
                  // Normalize the stored rccNumber the same way (strip
                  // non-alphanumerics, lowercase) so "RCC#4391", "rcc 4391",
                  // and "4391" all match regardless of stored formatting.
                  sql`regexp_replace(lower(${leadsTable.rccNumber}), '[^a-z0-9]', '', 'g') LIKE ${`%${normalized.toLowerCase()}%`}`
                )
              )
          )
            .map((r) => r.clientId)
            .filter((id): id is number => id != null)
        : [];

      const conditions = [
        ilike(clientsTable.firstName, `%${search}%`),
        ilike(clientsTable.lastName, `%${search}%`),
        sql`concat(${clientsTable.firstName}, ' ', ${clientsTable.lastName}) ILIKE ${`%${search}%`}`,
        ilike(clientsTable.company, `%${search}%`),
        ilike(clientsTable.email, `%${search}%`),
        ilike(clientsTable.phone, `%${search}%`),
      ];
      if (rccLeadClientIds.length > 0) {
        conditions.push(inArray(clientsTable.id, rccLeadClientIds));
      }

      searchCondition = or(...conditions);
    }

    // drizzle's .where() replaces the previous condition, so search and
    // status must be applied together (previously status silently dropped
    // the search filter).
    if (searchCondition || status) {
      query = query.where(and(
        eq(clientsTable.companyId, companyId),
        deletedFilter,
        searchCondition,
        status ? eq(clientsTable.status, status) : undefined,
      ));
    }

    const clients = await query.orderBy(clientsTable.lastName, clientsTable.firstName);
    const jobsByClient = await fetchJobsForClients(companyId, clients.map((c) => c.id));
    res.json(clients.map((c) => formatClient({ ...c, jobs: jobsByClient.get(c.id) ?? [] })));
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to fetch clients" });
  }
});

router.post("/clients", async (req, res) => {
  try {
    const companyId = req.user?.companyId;
    if (!companyId) return void res.status(401).json({ error: "No company context" });

    const body = validateBody(req, res, CreateClientBody);
    if (!body) return;

    // When the caller supplies an `Idempotency-Key` header (the
    // create-quote form sends one UUID for the whole chain) and a row
    // with that key already exists for this tenant, return it so a
    // retried/replayed POST doesn't create a second client. The partial
    // unique index on (company_id, idempotency_key) is the DB-level
    // safety net if two concurrent retries race the pre-check.
    const idempotencyKey = readIdempotencyKey(req);
    if (idempotencyKey) {
      const [existing] = await db.select().from(clientsTable).where(and(
        eq(clientsTable.companyId, companyId),
        eq(clientsTable.idempotencyKey, idempotencyKey),
      ));
      if (existing) {
        res.status(200).json(formatClient({ ...existing, jobCount: 0, totalJobValue: 0 }));
        return;
      }
    }

    // Run the lookup and the insert inside the same transaction so two
    // concurrent POST /clients requests for the same person can't both
    // pass the existence check and each create a new client row.
    let result: { client: typeof clientsTable.$inferSelect; created: boolean };
    try {
      result = await db.transaction(async (tx) => {
        // Take a transaction-scoped advisory lock keyed by the same identity
        // fields the dedup logic matches on, so a second concurrent request
        // for the same person waits for this insert to commit before running
        // its own existence check.
        await acquireClientDedupLock(tx, companyId, body.firstName, body.lastName, body.phone, body.email);
        const existingId = await findExistingClient(body.firstName, body.lastName, body.phone, body.email, companyId, tx);
        if (existingId) {
          const [existing] = await tx.select().from(clientsTable).where(and(eq(clientsTable.id, existingId), eq(clientsTable.companyId, companyId)));
          if (existing) {
            return { client: existing, created: false };
          }
        }
        const [inserted] = await tx.insert(clientsTable).values({ ...body, companyId, portalToken: generatePortalToken(), idempotencyKey: idempotencyKey ?? null }).returning();
        return { client: inserted, created: true };
      });
    } catch (err) {
      if (idempotencyKey && isIdempotencyKeyConflict(err)) {
        // A concurrent retry won the race and inserted the row first;
        // re-select it instead of returning 500.
        const [existing] = await db.select().from(clientsTable).where(and(
          eq(clientsTable.companyId, companyId),
          eq(clientsTable.idempotencyKey, idempotencyKey),
        ));
        if (existing) {
          res.status(200).json(formatClient({ ...existing, jobCount: 0, totalJobValue: 0 }));
          return;
        }
      }
      throw err;
    }

    res.status(result.created ? 201 : 200).json(formatClient({ ...result.client, jobCount: 0, totalJobValue: 0 }));
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to create client" });
  }
});

router.post("/clients/:id/portal-token", async (req, res) => {
  try {
    const companyId = req.user?.companyId;
    if (!companyId) return void res.status(401).json({ error: "No company context" });

    if (!validateBody(req, res, EmptyBody)) return;

    const id = parseInt(req.params.id);
    // Refuse to mint a portal token for a soft-deleted client — that would
    // resurrect the very portal access we just revoked. Admins must restore
    // the client first.
    const [client] = await db
      .update(clientsTable)
      .set({ portalToken: generatePortalToken(), updatedAt: new Date() })
      .where(and(eq(clientsTable.id, id), eq(clientsTable.companyId, companyId), isNull(clientsTable.deletedAt)))
      .returning();
    if (!client) return void res.status(404).json({ error: "Client not found" });
    res.json({ portalToken: client.portalToken });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to generate portal token" });
  }
});

// Emails the client their permanent portal link. Mints a token first if the
// client doesn't have one yet (same semantics as the copy-link flow).
router.post("/clients/:id/send-portal-link", async (req, res) => {
  try {
    const companyId = req.user?.companyId;
    if (!companyId) return void res.status(401).json({ error: "No company context" });
    if (!validateBody(req, res, EmptyBody)) return;

    const id = parseInt(req.params.id);
    const [client] = await db
      .select()
      .from(clientsTable)
      .where(and(eq(clientsTable.id, id), eq(clientsTable.companyId, companyId), isNull(clientsTable.deletedAt)));
    if (!client) return void res.status(404).json({ error: "Client not found" });
    if (!client.email) return void res.status(400).json({ error: "Client has no email on file" });

    let token = client.portalToken;
    if (!token) {
      token = generatePortalToken();
      await db
        .update(clientsTable)
        .set({ portalToken: token, updatedAt: new Date() })
        .where(eq(clientsTable.id, client.id));
    }

    // Credential-bearing link: must come from the allowlisted origin parser,
    // never a raw header-derived base URL.
    const { getTrustedPublicBaseUrl } = await import("../lib/publicBaseUrl");
    const portalUrl = `${getTrustedPublicBaseUrl(req)}/portal/${token}`;

    const esc = (v: string) => v.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
    const firstName = esc(client.firstName ?? "");
    const { sendOutlookEmail } = await import("../lib/outlookClient");
    await sendOutlookEmail({
      to: client.email,
      subject: "Your client portal — quotes, job status & payments",
      html: `
        <div style="font-family: Arial, sans-serif; max-width: 560px; margin: 0 auto; color: #222;">
          <p>Hi${firstName ? " " + firstName : ""},</p>
          <p>You can review and approve your quotes, follow your job's status, and view or pay invoices anytime — no calls needed — through your private client portal:</p>
          <p style="margin: 24px 0;">
            <a href="${portalUrl}" style="background: #1a56db; color: #fff; padding: 12px 24px; border-radius: 6px; text-decoration: none; font-weight: bold;">Open My Portal</a>
          </p>
          <p style="font-size: 13px; color: #666;">This link is private to you — please don't share it. Bookmark it for easy access.</p>
        </div>
      `,
      companyId,
    });

    res.json({ success: true });
  } catch (err) {
    console.error("send-portal-link error:", err);
    res.status(500).json({ error: "Failed to send portal link" });
  }
});

router.get("/clients/:id", async (req, res) => {
  try {
    const companyId = req.user?.companyId;
    if (!companyId) return void res.status(401).json({ error: "No company context" });

    const id = parseInt(req.params.id);
    const [client] = await db
      .select({
        id: clientsTable.id,
        firstName: clientsTable.firstName,
        lastName: clientsTable.lastName,
        company: clientsTable.company,
        email: clientsTable.email,
        phone: clientsTable.phone,
        address: clientsTable.address,
        city: clientsTable.city,
        state: clientsTable.state,
        zip: clientsTable.zip,
        notes: clientsTable.notes,
        status: clientsTable.status,
        portalToken: clientsTable.portalToken,
        createdAt: clientsTable.createdAt,
        updatedAt: clientsTable.updatedAt,
        deletedAt: clientsTable.deletedAt,
        jobCount: sql<number>`count(${jobsTable.id})`.as("job_count"),
        totalJobValue: sql<number>`coalesce(sum(${jobsTable.totalValue}::numeric), 0)`.as("total_job_value"),
      })
      .from(clientsTable)
      .leftJoin(jobsTable, and(eq(jobsTable.clientId, clientsTable.id), eq(jobsTable.companyId, companyId)))
      .where(and(eq(clientsTable.id, id), eq(clientsTable.companyId, companyId)))
      .groupBy(clientsTable.id);

    if (!client) return void res.status(404).json({ error: "Client not found" });
    const jobsByClient = await fetchJobsForClients(companyId, [client.id]);
    res.json(formatClient({ ...client, jobs: jobsByClient.get(client.id) ?? [] }));
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to fetch client" });
  }
});

router.put("/clients/:id", async (req, res) => {
  try {
    const companyId = req.user?.companyId;
    if (!companyId) return void res.status(401).json({ error: "No company context" });

    const id = parseInt(req.params.id);
    const body = validateBody(req, res, UpdateClientBody);
    if (!body) return;
    // Snapshot the current email BEFORE the update so we can detect the
    // "email was just added" transition (none → some) below.
    const [before] = await db
      .select({ email: clientsTable.email })
      .from(clientsTable)
      .where(and(eq(clientsTable.id, id), eq(clientsTable.companyId, companyId), isNull(clientsTable.deletedAt)));
    // Updates only apply to live clients. Restore the row first if you want
    // to edit a soft-deleted client.
    const [client] = await db
      .update(clientsTable)
      .set({ ...body, updatedAt: new Date() })
      .where(and(eq(clientsTable.id, id), eq(clientsTable.companyId, companyId), isNull(clientsTable.deletedAt)))
      .returning();
    if (!client) return void res.status(404).json({ error: "Client not found" });

    // If this save added an email to a client that had none, the outstanding
    // "job_reminder_no_email" alerts for this client are now resolved — mark
    // them read/completed, and send the appointment reminder right away for
    // any jobs already inside the reminder window (the daily sweep only
    // matches start_date = today+lead exactly, so it would never pick those
    // up). Best-effort: a failure here never fails the client update, which
    // has already been committed.
    const newEmail = (client.email ?? "").trim();
    const emailWasAdded = newEmail !== "" && (before?.email ?? "").trim() === "";
    if (emailWasAdded) {
      try {
        const result = await handleClientEmailAdded({
          id: client.id,
          companyId,
          email: newEmail,
          firstName: client.firstName,
          lastName: client.lastName,
        });
        if (result.sent > 0 || result.failed > 0) {
          console.log(
            `[Clients] Email added for client ${client.id}: catch-up reminders sent=${result.sent} failed=${result.failed}`,
          );
        }
      } catch (err) {
        console.error(
          `[Clients] Failed to resolve no-email alerts / send catch-up reminders for client ${client.id}:`,
          err,
        );
      }
      // Same catch-up for pending overdue-invoice payment reminders: resolve
      // the payment_reminder_no_email alerts and send the reminder now
      // instead of waiting for the next daily sweep. Best-effort as well.
      try {
        const result = await handleClientEmailAddedForInvoices({
          id: client.id,
          companyId,
          email: newEmail,
          firstName: client.firstName,
        });
        if (result.sent > 0 || result.failed > 0) {
          console.log(
            `[Clients] Email added for client ${client.id}: catch-up payment reminders sent=${result.sent} failed=${result.failed}`,
          );
        }
      } catch (err) {
        console.error(
          `[Clients] Failed to resolve payment no-email alerts / send catch-up payment reminders for client ${client.id}:`,
          err,
        );
      }
    }

    res.json(formatClient({ ...client, jobCount: 0, totalJobValue: 0 }));
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to update client" });
  }
});

router.delete("/clients/:id", async (req, res) => {
  try {
    const companyId = req.user?.companyId;
    if (!companyId) return void res.status(401).json({ error: "No company context" });

    const id = parseInt(req.params.id);
    // Soft-delete: stamp deleted_at and clear the portal token so any
    // outstanding portal links stop resolving immediately. The row is kept
    // so historical jobs/invoices/leads that reference this client still
    // render correctly. Admins can undo this from the "Deleted clients"
    // view, which calls POST /clients/:id/restore.
    const now = new Date();
    const [client] = await db
      .update(clientsTable)
      .set({ deletedAt: now, portalToken: null, updatedAt: now })
      .where(and(eq(clientsTable.id, id), eq(clientsTable.companyId, companyId), isNull(clientsTable.deletedAt)))
      .returning({ id: clientsTable.id });
    if (!client) {
      // Either the client doesn't exist for this company, or it was already
      // soft-deleted. Either way there's nothing to do — return 204 to keep
      // delete idempotent.
      return void res.status(204).send();
    }
    res.status(204).send();
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to delete client" });
  }
});

router.post("/clients/:id/restore", async (req, res) => {
  try {
    const companyId = req.user?.companyId;
    if (!companyId) return void res.status(401).json({ error: "No company context" });

    if (!validateBody(req, res, EmptyBody)) return;

    const id = parseInt(req.params.id);
    // Clear the soft-delete marker. The portal token was wiped on delete,
    // so issue a fresh one — admins can re-share a portal link from the
    // clients page after restoring.
    const [client] = await db
      .update(clientsTable)
      .set({ deletedAt: null, portalToken: generatePortalToken(), updatedAt: new Date() })
      .where(and(eq(clientsTable.id, id), eq(clientsTable.companyId, companyId), isNotNull(clientsTable.deletedAt)))
      .returning();
    if (!client) return void res.status(404).json({ error: "Deleted client not found" });
    res.json(formatClient({ ...client, jobCount: 0, totalJobValue: 0 }));
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to restore client" });
  }
});

function formatClient(c: FormatClientInput) {
  return {
    ...c,
    totalJobValue: c.totalJobValue != null ? Number(c.totalJobValue) : null,
    jobCount: c.jobCount != null ? Number(c.jobCount) : null,
    jobs: c.jobs ?? [],
    createdAt: c.createdAt instanceof Date ? c.createdAt.toISOString() : c.createdAt,
    updatedAt: c.updatedAt instanceof Date ? c.updatedAt.toISOString() : c.updatedAt,
    deletedAt: c.deletedAt instanceof Date ? c.deletedAt.toISOString() : c.deletedAt ?? null,
  };
}

export default router;
