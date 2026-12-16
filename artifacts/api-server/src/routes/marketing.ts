import { Router, type IRouter, type Request, type Response, type NextFunction } from "express";
import { z } from "zod";
import {
  db,
  companiesTable,
  marketingCampaignsTable,
  marketingItemsTable,
  marketingProspectsTable,
  notificationsTable,
  type MarketingCampaign,
  type MarketingItem,
} from "@workspace/db";
import { and, eq, desc, gte, inArray, isNull, isNotNull, sql } from "drizzle-orm";
import {
  generateMarketingCampaign,
  regenerateMarketingItem,
  normalizeProspectName,
  getEmailAngles,
  getSocialAngles,
} from "../lib/marketingGeneration";
import { getCompanyIdentity, type CompanyIdentity } from "../lib/companyIdentity";
import { buildCampaignPdf } from "../lib/marketingPdf";
import { consumeAiCredit, requireAiCredit, AI_LIMIT_MESSAGE } from "../lib/aiQuota";
import { uploadFileToMarketingFolder } from "../lib/googleDrive";
import {
  sendOutlookEmail,
  isOutlookConfigured,
  findLatestReplyFromSender,
} from "../lib/outlookClient";
import {
  metaConfigured,
  linkedinConfigured,
  getToken,
  deleteToken,
  metaAuthUrl,
  linkedinAuthUrl,
  completeMetaConnect,
  completeLinkedinConnect,
  selectMetaPage,
  metaPendingPages,
  metaNeedsReconnect,
  MetaConnectError,
  publishFacebookPost,
  publishInstagramPost,
  publishLinkedinPost,
} from "../lib/marketingSocial";
import { encryptToken, decryptToken } from "../lib/marketingCrypto";
import { classifyMarketingSendError } from "../lib/marketingSendErrors";

const router: IRouter = Router();

// Only the newest N campaigns are kept per company; older ones (and their
// items, via FK cascade) are pruned whenever a new campaign is created.
export const MARKETING_CAMPAIGN_CAP = 5;

// The Marketing tab is admin-only: PM/foreman worker tokens authenticate
// against the admin API surface, so this per-route gate returns 403 for
// any worker-token principal (same pattern as payroll/audit-log).
function isAdmin(req: Request): boolean {
  const id = (req.user as { id?: unknown } | undefined)?.id;
  return !!req.user && !String(id).startsWith("worker:");
}

function requireAdmin(req: Request, res: Response, next: NextFunction) {
  if (!isAdmin(req)) {
    res.status(403).json({ error: "Admin access required" });
    return;
  }
  next();
}

router.use("/marketing", requireAdmin);

function companyIdOf(req: Request): number {
  return (req.user as { companyId: number }).companyId;
}

const EASTERN_TZ = "America/New_York";

function todayEastern(): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: EASTERN_TZ,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
}

export function nowEasternHHMM(): string {
  return new Intl.DateTimeFormat("en-GB", {
    timeZone: EASTERN_TZ,
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(new Date());
}

// ---------------------------------------------------------------------------
// Campaign generation (shared by the Run button and the daily auto-run).

export async function runMarketingCampaignForCompany(
  companyId: number,
  source: "manual" | "auto",
): Promise<{ campaign: MarketingCampaign; items: MarketingItem[] }> {
  const companyRows = await db
    .select({
      id: companiesTable.id,
      emailAngleIdx: companiesTable.marketingEmailAngleIdx,
      socialAngleIdx: companiesTable.marketingSocialAngleIdx,
    })
    .from(companiesTable)
    .where(eq(companiesTable.id, companyId))
    .limit(1);
  const company = companyRows[0];
  if (!company) throw new Error("Company not found");

  // White-label: prompts and angle rotations speak as the campaign's
  // company (RCC keeps its historical claims; others get neutral ones).
  const identity = await getCompanyIdentity(companyId);
  const marketingCompany = { name: identity.name, address: identity.address, isRcc: identity.isRcc };
  const emailAngles = getEmailAngles(marketingCompany);
  const socialAngles = getSocialAngles(marketingCompany);
  const emailAngle = emailAngles[(company.emailAngleIdx ?? 0) % emailAngles.length];
  const socialAngle = socialAngles[(company.socialAngleIdx ?? 0) % socialAngles.length];

  // Prospect contact log → exclusion list for the prompt (most recent 250).
  const priorProspects = await db
    .select({
      companyName: marketingProspectsTable.companyName,
      normalizedName: marketingProspectsTable.normalizedName,
    })
    .from(marketingProspectsTable)
    .where(eq(marketingProspectsTable.companyId, companyId))
    .orderBy(desc(marketingProspectsTable.contactedAt))
    .limit(250);
  const priorNormalized = new Set(priorProspects.map((p) => p.normalizedName));

  const runDate = todayEastern();

  // Generate until we have 3 fresh (never-contacted) prospects with matching
  // cold emails, re-calling Claude with an updated exclusion list — bounded
  // at 3 attempts so a stubborn model can't loop forever. Social posts come
  // from the first successful generation.
  type FreshPair = {
    prospect: Awaited<ReturnType<typeof generateMarketingCampaign>>["prospects"][number];
    email: Awaited<ReturnType<typeof generateMarketingCampaign>>["emails"][number];
  };
  const fresh: FreshPair[] = [];
  const seenNormalized = new Set(priorNormalized);
  let socialPosts: Awaited<ReturnType<typeof generateMarketingCampaign>>["socialPosts"] | null = null;
  // One AI credit per marketing run (regenerate attempts inside are free).
  if (!(await consumeAiCredit(companyId))) throw new Error(AI_LIMIT_MESSAGE);
  const MAX_GENERATION_ATTEMPTS = 3;
  for (let attempt = 0; attempt < MAX_GENERATION_ATTEMPTS && fresh.length < 3; attempt++) {
    const generated = await generateMarketingCampaign({
      emailAngle,
      socialAngle,
      excludeCompanies: [
        ...priorProspects.map((p) => p.companyName),
        ...fresh.map((f) => f.prospect.companyName),
      ],
      date: runDate,
      company: marketingCompany,
    });
    if (!socialPosts) socialPosts = generated.socialPosts;
    for (const p of generated.prospects) {
      if (fresh.length >= 3) break;
      const norm = normalizeProspectName(p.companyName);
      // Belt-and-braces dedupe: skip anything Claude returned despite the
      // exclusion list (matching on normalized name).
      if (seenNormalized.has(norm)) continue;
      const email = generated.emails.find(
        (e) => normalizeProspectName(e.prospectCompany) === norm,
      );
      if (!email) continue;
      seenNormalized.add(norm);
      fresh.push({ prospect: p, email });
    }
  }
  if (fresh.length < 3 || !socialPosts || socialPosts.length < 3) {
    // Strict 3/3/3 contract: never persist a partial campaign. The caller
    // surfaces the error (manual run → toast; auto sweep → claim release
    // so a later tick retries today).
    throw new Error(
      `Campaign generation could not produce 3 never-contacted prospects with matching emails after ${MAX_GENERATION_ATTEMPTS} attempts (got ${fresh.length}). Try again shortly.`,
    );
  }
  const freshProspects = fresh.map((f) => f.prospect);

  const result = await db.transaction(async (tx) => {
    // Serialize campaign-number allocation per company: lock the company row
    // so concurrent runs can't both read the same max(campaign_number). A
    // unique index on (company_id, campaign_number) backstops this at the DB.
    await tx
      .select({ id: companiesTable.id })
      .from(companiesTable)
      .where(eq(companiesTable.id, companyId))
      .for("update");
    const maxRows = await tx
      .select({ max: sql<number | null>`max(${marketingCampaignsTable.campaignNumber})` })
      .from(marketingCampaignsTable)
      .where(eq(marketingCampaignsTable.companyId, companyId));
    const campaignNumber = (Number(maxRows[0]?.max) || 0) + 1;

    const campaignRows = await tx
      .insert(marketingCampaignsTable)
      .values({
        companyId,
        campaignNumber,
        runDate,
        source,
        emailAngle,
        socialAngle,
      })
      .returning();
    const campaign = campaignRows[0];

    const itemValues: (typeof marketingItemsTable.$inferInsert)[] = [];
    for (const { prospect: p, email } of fresh) {
      itemValues.push({
        campaignId: campaign.id,
        companyId,
        kind: "email",
        prospectCompany: p.companyName,
        prospectContact: p.contactPerson,
        prospectLocation: p.location,
        prospectEmail: p.email,
        prospectDescription: p.description,
        lowConfidence: p.lowConfidence,
        angle: emailAngle,
        subject: email.subject,
        content: email.body,
      });
    }
    for (const post of socialPosts ?? []) {
      itemValues.push({
        campaignId: campaign.id,
        companyId,
        kind: "social",
        platform: post.platform,
        angle: socialAngle,
        content: post.content,
        hashtags: post.hashtags,
      });
    }
    const items = itemValues.length
      ? await tx.insert(marketingItemsTable).values(itemValues).returning()
      : [];

    // Record every sourced prospect in the contact log at generation time
    // so the same business is never re-sourced, even if rejected.
    if (freshProspects.length) {
      await tx
        .insert(marketingProspectsTable)
        .values(
          freshProspects.map((p) => ({
            companyId,
            companyName: p.companyName,
            normalizedName: normalizeProspectName(p.companyName),
            email: p.email,
          })),
        )
        .onConflictDoNothing();
    }

    // Advance the angle rotation for tomorrow's run.
    await tx
      .update(companiesTable)
      .set({
        marketingEmailAngleIdx: ((company.emailAngleIdx ?? 0) + 1) % emailAngles.length,
        marketingSocialAngleIdx: ((company.socialAngleIdx ?? 0) + 1) % socialAngles.length,
      })
      .where(eq(companiesTable.id, companyId));

    // Cap the campaign history: keep only the newest MARKETING_CAMPAIGN_CAP
    // campaigns per company. Older ones are deleted outright — their items
    // go with them via the campaign_id FK cascade, while the prospect
    // contact log and Drive PDF archives are company-level and survive, so
    // dedupe history and archived copies are unaffected.
    const staleCampaigns = await tx
      .select({ id: marketingCampaignsTable.id })
      .from(marketingCampaignsTable)
      .where(eq(marketingCampaignsTable.companyId, companyId))
      .orderBy(desc(marketingCampaignsTable.campaignNumber))
      .offset(MARKETING_CAMPAIGN_CAP);
    if (staleCampaigns.length) {
      await tx.delete(marketingCampaignsTable).where(
        inArray(
          marketingCampaignsTable.id,
          staleCampaigns.map((c) => c.id),
        ),
      );
    }

    return { campaign, items: items as MarketingItem[] };
  });

  // Archive to Drive outside the transaction — a Drive outage must never
  // roll back the generated campaign. Failures are recorded for Retry.
  await archiveCampaignToDrive(result.campaign, result.items);
  return result;
}

async function archiveCampaignToDrive(
  campaign: MarketingCampaign,
  items: MarketingItem[],
): Promise<{ ok: boolean; error?: string }> {
  try {
    const identity = await getCompanyIdentity(campaign.companyId);
    const pdf = await buildCampaignPdf(campaign, items, identity.name);
    const fileName = `Marketing Campaign ${campaign.campaignNumber} - ${campaign.runDate}.pdf`;
    // Spec: retry a failed Drive save once automatically before flagging
    // it for the manual Retry button.
    let uploaded: Awaited<ReturnType<typeof uploadFileToMarketingFolder>>;
    try {
      uploaded = await uploadFileToMarketingFolder(campaign.companyId, pdf, fileName, "application/pdf");
    } catch (firstErr) {
      console.warn(
        `[Marketing] Drive upload failed for campaign ${campaign.id}, retrying once:`,
        firstErr,
      );
      uploaded = await uploadFileToMarketingFolder(campaign.companyId, pdf, fileName, "application/pdf");
    }
    await db
      .update(marketingCampaignsTable)
      .set({
        driveStatus: "saved",
        driveFileId: uploaded.driveFileId,
        driveLink: uploaded.webViewLink,
        driveError: null,
      })
      .where(eq(marketingCampaignsTable.id, campaign.id));
    return { ok: true };
  } catch (err) {
    const message = err instanceof Error ? err.message : "Drive upload failed";
    console.error(`[Marketing] Drive archive failed for campaign ${campaign.id}:`, err);
    await db
      .update(marketingCampaignsTable)
      .set({ driveStatus: "failed", driveError: message })
      .where(eq(marketingCampaignsTable.id, campaign.id))
      .catch(() => {});
    return { ok: false, error: message };
  }
}

router.post("/marketing/run", async (req: Request, res: Response) => {
  try {
    const { campaign, items } = await runMarketingCampaignForCompany(companyIdOf(req), "manual");
    res.status(201).json({ campaign, items });
  } catch (err) {
    console.error("[Marketing] Run failed:", err);
    res.status(502).json({
      error: err instanceof Error ? err.message : "Campaign generation failed",
    });
  }
});

// ---------------------------------------------------------------------------
// Campaign listing

router.get("/marketing/campaigns", async (req: Request, res: Response) => {
  const companyId = companyIdOf(req);
  const campaigns = await db
    .select()
    .from(marketingCampaignsTable)
    .where(eq(marketingCampaignsTable.companyId, companyId))
    .orderBy(desc(marketingCampaignsTable.createdAt))
    .limit(30);
  const items = await db
    .select()
    .from(marketingItemsTable)
    .where(eq(marketingItemsTable.companyId, companyId))
    .orderBy(desc(marketingItemsTable.createdAt));
  const byCampaign = new Map<number, MarketingItem[]>();
  for (const item of items as MarketingItem[]) {
    const list = byCampaign.get(item.campaignId) ?? [];
    list.push(item);
    byCampaign.set(item.campaignId, list);
  }
  res.json(
    (campaigns as MarketingCampaign[]).map((c) => ({
      ...c,
      items: (byCampaign.get(c.id) ?? []).sort((a, b) => a.id - b.id),
    })),
  );
});

// ---------------------------------------------------------------------------
// Per-angle cold-email stats: sent / replied counts across all campaigns
// so RCC can see which of the rotating angles actually lands.

router.get("/marketing/stats", async (req: Request, res: Response) => {
  const rows = await db
    .select({
      angle: marketingItemsTable.angle,
      sent: sql<number>`count(*) filter (where ${marketingItemsTable.status} = 'sent')`,
      replied: sql<number>`count(*) filter (where ${marketingItemsTable.repliedAt} is not null)`,
    })
    .from(marketingItemsTable)
    .where(
      and(
        eq(marketingItemsTable.companyId, companyIdOf(req)),
        eq(marketingItemsTable.kind, "email"),
      ),
    )
    .groupBy(marketingItemsTable.angle);
  res.json(
    rows
      .map((r) => ({ angle: r.angle, sent: Number(r.sent), replied: Number(r.replied) }))
      .filter((r) => r.angle && r.sent > 0)
      .sort((a, b) => b.replied - a.replied || b.sent - a.sent),
  );
});

// ---------------------------------------------------------------------------
// Reply-poll sweep (called by the scheduler): checks the Outlook inbox for
// messages from prospect addresses that arrived after the cold email was
// sent, and stamps replied_at on the matching items.

const REPLY_LOOKBACK_DAYS = 60;

export async function runMarketingReplySweep(): Promise<void> {
  if (!(await isOutlookConfigured().catch(() => false))) return;
  const cutoff = new Date(Date.now() - REPLY_LOOKBACK_DAYS * 24 * 60 * 60 * 1000);
  const candidates = (await db
    .select({
      id: marketingItemsTable.id,
      companyId: marketingItemsTable.companyId,
      prospectCompany: marketingItemsTable.prospectCompany,
      prospectEmail: marketingItemsTable.prospectEmail,
      publishedAt: marketingItemsTable.publishedAt,
    })
    .from(marketingItemsTable)
    .where(
      and(
        eq(marketingItemsTable.kind, "email"),
        eq(marketingItemsTable.status, "sent"),
        isNull(marketingItemsTable.repliedAt),
        isNotNull(marketingItemsTable.prospectEmail),
        isNotNull(marketingItemsTable.publishedAt),
        gte(marketingItemsTable.publishedAt, cutoff),
      ),
    )) as {
    id: number;
    companyId: number;
    prospectCompany: string | null;
    prospectEmail: string | null;
    publishedAt: Date | null;
  }[];

  // One Graph query per distinct prospect address (not per item).
  type SweepItem = {
    id: number;
    companyId: number;
    prospectCompany: string | null;
    publishedAt: Date;
  };
  const byAddress = new Map<string, SweepItem[]>();
  for (const c of candidates) {
    const address = (c.prospectEmail ?? "").trim().toLowerCase();
    if (!address || !c.publishedAt) continue;
    const list = byAddress.get(address) ?? [];
    list.push({
      id: c.id,
      companyId: c.companyId,
      prospectCompany: c.prospectCompany,
      publishedAt: c.publishedAt,
    });
    byAddress.set(address, list);
  }

  for (const [address, items] of byAddress) {
    try {
      const earliestSent = new Date(Math.min(...items.map((i) => i.publishedAt.getTime())));
      const received = await findLatestReplyFromSender({
        fromAddress: address,
        since: earliestSent,
      });
      if (!received) continue;
      // Only items sent before the reply arrived count as replied-to.
      const repliedIds = items.filter((i) => i.publishedAt.getTime() <= received.getTime());
      for (const item of repliedIds) {
        // Stamp + notify atomically: the guarded update (replied_at IS NULL)
        // means only the first sweep tick to flip it claims the right to
        // notify — no duplicates on later sweeps or concurrent instances —
        // and wrapping both in one transaction means a failed notification
        // insert rolls the stamp back too, so a later sweep retries instead
        // of leaving the item claimed with no one ever told.
        await db.transaction(async (tx) => {
          const stamped = await tx
            .update(marketingItemsTable)
            .set({ repliedAt: received })
            .where(
              and(eq(marketingItemsTable.id, item.id), isNull(marketingItemsTable.repliedAt)),
            )
            .returning({ id: marketingItemsTable.id });
          if (!stamped.length) return;
          const prospect = item.prospectCompany?.trim() || address;
          await tx.insert(notificationsTable).values({
            companyId: item.companyId,
            type: "marketing_reply",
            title: `${prospect} replied to your cold email`,
            message: `A reply from ${address} arrived in the inbox. Follow up while the lead is warm.`,
            relatedType: "marketing_item",
            relatedId: item.id,
          });
        });
      }
    } catch (err) {
      // One bad address must not abort the whole sweep.
      console.error(`[Marketing] Reply poll failed for ${address}:`, err);
    }
  }
}

// ---------------------------------------------------------------------------
// Item decisions: approve (send/publish), reject, regenerate, retry.

async function loadItem(req: Request, res: Response): Promise<MarketingItem | null> {
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) {
    res.status(400).json({ error: "Invalid item id" });
    return null;
  }
  const rows = await db
    .select()
    .from(marketingItemsTable)
    .where(and(eq(marketingItemsTable.id, id), eq(marketingItemsTable.companyId, companyIdOf(req))))
    .limit(1);
  const item = (rows as MarketingItem[])[0];
  if (!item) {
    res.status(404).json({ error: "Item not found" });
    return null;
  }
  return item;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function coldEmailHtml(body: string, identity: CompanyIdentity): string {
  const paragraphs = body
    .split(/\n{2,}/)
    .map((p) => `<p style="margin:0 0 14px;">${escapeHtml(p.trim()).replace(/\n/g, "<br/>")}</p>`)
    .join("");
  // CAN-SPAM: identify the sender with a physical postal address and give
  // recipients a clear way to opt out of future email. The footer speaks
  // as the sending company; RCC keeps its historical marketing website.
  const footerParts = [escapeHtml(identity.name)];
  if (identity.address) footerParts.push(escapeHtml(identity.address));
  const websiteLink = identity.isRcc
    ? ` ·
      <a href="https://rccmasonryconcrete.com" style="color:#6b7280;">rccmasonryconcrete.com</a>`
    : "";
  return `
  <div style="font-family: Arial, Helvetica, sans-serif; color:#1f2937; font-size:15px; line-height:1.6; max-width:640px;">
    ${paragraphs}
    <hr style="border:none; border-top:1px solid #e5e7eb; margin:24px 0 12px;"/>
    <p style="margin:0; color:#6b7280; font-size:12px;">
      ${footerParts.join(" · ")}${websiteLink}<br/>
      If you'd prefer not to receive emails from us, just reply with "unsubscribe" and we'll remove you from our list.
    </p>
  </div>`;
}

async function sendOrPublishItem(item: MarketingItem): Promise<MarketingItem> {
  const now = new Date();
  let status: string;
  let errorMessage: string | null = null;
  let errorCode: string | null = null;

  if (item.kind === "email") {
    const to = (item.prospectEmail ?? "").trim();
    if (!to) {
      status = "failed";
      errorMessage = "No email address for this prospect — add one manually or reject the item.";
    } else {
      try {
        const identity = await getCompanyIdentity(item.companyId);
        await sendOutlookEmail({
          to,
          subject: item.subject ?? identity.name,
          html: coldEmailHtml(item.content, identity),
          companyId: item.companyId,
        });
        status = "sent";
      } catch (err) {
        status = "failed";
        errorMessage = err instanceof Error ? err.message : "Email send failed";
        // Recognize known provider failures (e.g. Microsoft account
        // suspension) so the frontend can show translated guidance instead
        // of the raw provider text.
        errorCode = classifyMarketingSendError(errorMessage);
      }
    }
  } else {
    const text = item.hashtags?.length
      ? `${item.content}\n\n${item.hashtags.map((h) => `#${h}`).join(" ")}`
      : item.content;
    const result =
      item.platform === "facebook"
        ? await publishFacebookPost(item.companyId, text)
        : item.platform === "instagram"
          ? await publishInstagramPost(item.companyId, text)
          : await publishLinkedinPost(item.companyId, text);
    if (result.ok) {
      status = "published";
    } else if (result.manual) {
      status = "manual";
      errorMessage = result.error ?? null;
    } else {
      status = "failed";
      errorMessage = result.error ?? "Publish failed";
    }
  }

  const updated = await db
    .update(marketingItemsTable)
    .set({
      status,
      errorMessage,
      errorCode,
      decidedAt: now,
      publishedAt: status === "sent" || status === "published" ? now : null,
    })
    .where(eq(marketingItemsTable.id, item.id))
    .returning();
  return (updated as MarketingItem[])[0] ?? { ...item, status, errorMessage, errorCode };
}

const APPROVABLE = new Set(["pending", "failed", "manual"]);

router.post("/marketing/items/:id/approve", async (req: Request, res: Response) => {
  const item = await loadItem(req, res);
  if (!item) return;
  if (!APPROVABLE.has(item.status)) {
    res.status(409).json({ error: `Item is already ${item.status}` });
    return;
  }
  res.json(await sendOrPublishItem(item));
});

// Retry is approval semantics for a failed item (kept as its own endpoint
// so the UI reads clearly).
router.post("/marketing/items/:id/retry", async (req: Request, res: Response) => {
  const item = await loadItem(req, res);
  if (!item) return;
  if (item.status !== "failed" && item.status !== "manual") {
    res.status(409).json({ error: `Only failed items can be retried (item is ${item.status})` });
    return;
  }
  res.json(await sendOrPublishItem(item));
});

router.post("/marketing/items/:id/reject", async (req: Request, res: Response) => {
  const item = await loadItem(req, res);
  if (!item) return;
  if (item.status !== "pending" && item.status !== "failed" && item.status !== "manual") {
    res.status(409).json({ error: `Item is already ${item.status}` });
    return;
  }
  const updated = await db
    .update(marketingItemsTable)
    .set({ status: "rejected", decidedAt: new Date() })
    .where(eq(marketingItemsTable.id, item.id))
    .returning();
  res.json((updated as MarketingItem[])[0] ?? { ...item, status: "rejected" });
});

router.post("/marketing/items/:id/regenerate", async (req: Request, res: Response) => {
  const item = await loadItem(req, res);
  if (!item) return;
  if (item.status !== "pending" && item.status !== "rejected") {
    res.status(409).json({ error: `Only pending or rejected items can be regenerated` });
    return;
  }
  if (!(await requireAiCredit(item.companyId, res))) return;
  try {
    const identity = await getCompanyIdentity(item.companyId);
    const regenerated = await regenerateMarketingItem({
      kind: item.kind as "email" | "social",
      platform: item.platform,
      angle: item.angle ?? "",
      date: todayEastern(),
      prospect:
        item.kind === "email"
          ? {
              companyName: item.prospectCompany ?? "",
              contactPerson: item.prospectContact,
              location: item.prospectLocation,
              description: item.prospectDescription,
            }
          : null,
      previousContent: item.content,
      company: { name: identity.name, address: identity.address, isRcc: identity.isRcc },
    });
    const updated = await db
      .update(marketingItemsTable)
      .set({
        content: regenerated.content,
        subject: item.kind === "email" ? (regenerated.subject ?? item.subject) : item.subject,
        hashtags: item.kind === "social" && regenerated.hashtags.length ? regenerated.hashtags : item.hashtags,
        status: "pending",
        errorMessage: null,
        errorCode: null,
        decidedAt: null,
      })
      .where(eq(marketingItemsTable.id, item.id))
      .returning();
    res.json((updated as MarketingItem[])[0]);
  } catch (err) {
    console.error("[Marketing] Regenerate failed:", err);
    res.status(502).json({ error: err instanceof Error ? err.message : "Regeneration failed" });
  }
});

// ---------------------------------------------------------------------------
// Drive archive retry

router.post("/marketing/campaigns/:id/archive", async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) {
    res.status(400).json({ error: "Invalid campaign id" });
    return;
  }
  const rows = await db
    .select()
    .from(marketingCampaignsTable)
    .where(and(eq(marketingCampaignsTable.id, id), eq(marketingCampaignsTable.companyId, companyIdOf(req))))
    .limit(1);
  const campaign = (rows as MarketingCampaign[])[0];
  if (!campaign) {
    res.status(404).json({ error: "Campaign not found" });
    return;
  }
  const items = await db
    .select()
    .from(marketingItemsTable)
    .where(eq(marketingItemsTable.campaignId, campaign.id));
  const result = await archiveCampaignToDrive(campaign, items as MarketingItem[]);
  if (!result.ok) {
    res.status(502).json({ error: result.error });
    return;
  }
  const fresh = await db
    .select()
    .from(marketingCampaignsTable)
    .where(eq(marketingCampaignsTable.id, campaign.id))
    .limit(1);
  res.json((fresh as MarketingCampaign[])[0] ?? campaign);
});

// ---------------------------------------------------------------------------
// Settings (daily auto-run)

const SettingsBody = z.object({
  autoRunEnabled: z.boolean().optional(),
  autoRunTime: z
    .string()
    .regex(/^([01]\d|2[0-3]):[0-5]\d$/, "Time must be HH:MM (24h)")
    .optional(),
});

router.get("/marketing/settings", async (req: Request, res: Response) => {
  const rows = await db
    .select({
      autoRunEnabled: companiesTable.marketingAutoRunEnabled,
      autoRunTime: companiesTable.marketingAutoRunTime,
      lastAutoRunDate: companiesTable.marketingLastAutoRunDate,
    })
    .from(companiesTable)
    .where(eq(companiesTable.id, companyIdOf(req)))
    .limit(1);
  if (!rows[0]) {
    res.status(404).json({ error: "Company not found" });
    return;
  }
  res.json(rows[0]);
});

router.put("/marketing/settings", async (req: Request, res: Response) => {
  const parsed = SettingsBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message ?? "Invalid settings" });
    return;
  }
  const updates: Record<string, unknown> = {};
  if (parsed.data.autoRunEnabled !== undefined) updates.marketingAutoRunEnabled = parsed.data.autoRunEnabled;
  if (parsed.data.autoRunTime !== undefined) updates.marketingAutoRunTime = parsed.data.autoRunTime;
  if (Object.keys(updates).length === 0) {
    res.status(400).json({ error: "Nothing to update" });
    return;
  }
  const updated = await db
    .update(companiesTable)
    .set(updates)
    .where(eq(companiesTable.id, companyIdOf(req)))
    .returning({
      autoRunEnabled: companiesTable.marketingAutoRunEnabled,
      autoRunTime: companiesTable.marketingAutoRunTime,
      lastAutoRunDate: companiesTable.marketingLastAutoRunDate,
    });
  res.json(updated[0]);
});

// ---------------------------------------------------------------------------
// Platform connections + OAuth

router.get("/marketing/connections", async (req: Request, res: Response) => {
  const companyId = companyIdOf(req);
  const [outlookOk, metaToken, linkedinToken] = await Promise.all([
    isOutlookConfigured().catch(() => false),
    getToken(companyId, "meta"),
    getToken(companyId, "linkedin"),
  ]);
  const pendingPages = metaPendingPages(metaToken);
  res.json({
    outlook: { configured: true, connected: outlookOk },
    meta: {
      configured: metaConfigured(),
      // A pending multi-Page selection is not "connected" yet — the user
      // still has to pick which Page to use.
      connected: !!metaToken && pendingPages.length === 0,
      accountLabel: metaToken?.accountLabel ?? null,
      pageName: metaToken?.meta?.pageName ?? null,
      instagramLinked: !!metaToken?.meta?.igUserId,
      needsReconnect: metaNeedsReconnect(metaToken),
      tokenExpiresAt: metaToken?.expiresAt ? new Date(metaToken.expiresAt).toISOString() : null,
      pendingPages,
    },
    linkedin: {
      configured: linkedinConfigured(),
      connected: !!linkedinToken,
      accountLabel: linkedinToken?.accountLabel ?? null,
    },
  });
});

const OAUTH_STATE_TTL_MS = 15 * 60 * 1000;

// The state param carries everything the callback needs (companyId,
// redirectUri used for the code exchange, and the app URL to return to),
// AES-256-GCM encrypted+authenticated so it can't be forged or replayed
// across tenants.
function buildOauthState(payload: { companyId: number; redirectUri: string; returnTo: string }): string {
  return encodeURIComponent(encryptToken(JSON.stringify({ ...payload, ts: Date.now() })));
}

function parseOauthState(state: string): { companyId: number; redirectUri: string; returnTo: string } {
  const parsed = JSON.parse(decryptToken(decodeURIComponent(state))) as {
    companyId: number;
    redirectUri: string;
    returnTo: string;
    ts: number;
  };
  if (!parsed.ts || Date.now() - parsed.ts > OAUTH_STATE_TTL_MS) {
    throw new Error("OAuth state expired — start the connection again.");
  }
  return parsed;
}

router.get("/marketing/oauth/:platform/start", async (req: Request, res: Response) => {
  const platform = req.params.platform;
  const redirectUri = String(req.query.redirectUri ?? "");
  const returnTo = String(req.query.returnTo ?? "/");
  if (!redirectUri.startsWith("https://") && !redirectUri.startsWith("http://")) {
    res.status(400).json({ error: "redirectUri is required" });
    return;
  }
  const state = buildOauthState({ companyId: companyIdOf(req), redirectUri, returnTo });
  if (platform === "meta") {
    if (!metaConfigured()) {
      res.status(409).json({ error: "Meta app credentials are not configured" });
      return;
    }
    res.json({ url: metaAuthUrl(redirectUri, state) });
  } else if (platform === "linkedin") {
    if (!linkedinConfigured()) {
      res.status(409).json({ error: "LinkedIn app credentials are not configured" });
      return;
    }
    res.json({ url: linkedinAuthUrl(redirectUri, state) });
  } else {
    res.status(400).json({ error: "Unknown platform" });
  }
});

router.get("/marketing/oauth/:platform/callback", async (req: Request, res: Response) => {
  const platform = req.params.platform;
  const code = String(req.query.code ?? "");
  const rawState = String(req.query.state ?? "");
  let returnTo = "/";
  try {
    const state = parseOauthState(rawState);
    returnTo = state.returnTo || "/";
    // Constrain to same-origin relative paths (no open redirect).
    if (!returnTo.startsWith("/") || returnTo.startsWith("//")) returnTo = "/";
    if (!code) {
      // The user hit "Cancel" / declined permissions on the provider page.
      if (req.query.error === "access_denied") {
        throw new MetaConnectError(
          "permissions_declined",
          String(req.query.error_description ?? "Permissions were declined."),
        );
      }
      throw new Error(String(req.query.error_description ?? "Authorization was cancelled."));
    }
    if (platform === "meta") {
      const result = await completeMetaConnect({
        companyId: state.companyId,
        code,
        redirectUri: state.redirectUri,
      });
      if (result.pendingPages?.length) {
        // Multiple Pages — send the user back to pick one.
        res.redirect(`${returnTo}${returnTo.includes("?") ? "&" : "?"}connect_pending=meta`);
        return;
      }
    } else if (platform === "linkedin") {
      await completeLinkedinConnect({ companyId: state.companyId, code, redirectUri: state.redirectUri });
    } else {
      throw new Error("Unknown platform");
    }
    res.redirect(`${returnTo}${returnTo.includes("?") ? "&" : "?"}connected=${platform}`);
  } catch (err) {
    console.error(`[Marketing] OAuth callback failed (${platform}):`, err);
    const code = err instanceof MetaConnectError ? err.code : "oauth_failed";
    const msg = encodeURIComponent(err instanceof Error ? err.message : "Connection failed");
    const sep = returnTo.includes("?") ? "&" : "?";
    res.redirect(
      `${returnTo}${sep}connect_error=${msg}&connect_error_code=${encodeURIComponent(code)}&connect_platform=${encodeURIComponent(String(platform ?? ""))}`,
    );
  }
});

// Finish a pending multi-Page Meta connection with the chosen Page.
const SelectPageBody = z.object({ pageId: z.string().min(1) });

router.post("/marketing/connections/meta/select-page", async (req: Request, res: Response) => {
  const parsed = SelectPageBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "pageId is required" });
    return;
  }
  try {
    const { label } = await selectMetaPage(companyIdOf(req), parsed.data.pageId);
    res.json({ ok: true, label });
  } catch (err) {
    if (err instanceof MetaConnectError) {
      const status = err.code === "no_pending_selection" ? 409 : err.code === "page_not_found" ? 404 : 400;
      res.status(status).json({ error: err.message, code: err.code });
      return;
    }
    console.error("[Marketing] Meta page selection failed:", err);
    res.status(500).json({ error: err instanceof Error ? err.message : "Page selection failed" });
  }
});

router.delete("/marketing/connections/:platform", async (req: Request, res: Response) => {
  const platform = req.params.platform;
  if (platform !== "meta" && platform !== "linkedin") {
    res.status(400).json({ error: "Unknown platform" });
    return;
  }
  await deleteToken(companyIdOf(req), platform);
  res.json({ ok: true });
});

// ---------------------------------------------------------------------------
// Daily auto-run sweep (called by the scheduler every 15 minutes).
// GENERATE-ONLY: nothing is ever sent or published without an explicit
// approval click in the review screen.

export async function runMarketingAutoSweep(): Promise<void> {
  const today = todayEastern();
  const nowHHMM = nowEasternHHMM();
  const companies = await db
    .select({
      id: companiesTable.id,
      autoRunTime: companiesTable.marketingAutoRunTime,
      lastRun: companiesTable.marketingLastAutoRunDate,
    })
    .from(companiesTable)
    .where(eq(companiesTable.marketingAutoRunEnabled, true));

  for (const company of companies) {
    try {
      if ((company.lastRun ?? "") === today) continue;
      if ((company.autoRunTime ?? "07:00") > nowHHMM) continue;

      // Claim first (guarded update) so overlapping sweeps or multi-instance
      // deployments can't double-generate for the same day.
      const claimed = await db
        .update(companiesTable)
        .set({ marketingLastAutoRunDate: today })
        .where(
          and(
            eq(companiesTable.id, company.id),
            eq(companiesTable.marketingAutoRunEnabled, true),
            sql`${companiesTable.marketingLastAutoRunDate} IS DISTINCT FROM ${today}`,
          ),
        )
        .returning({ id: companiesTable.id });
      if (!claimed.length) continue;

      try {
        const { campaign, items } = await runMarketingCampaignForCompany(company.id, "auto");
        await db.insert(notificationsTable).values({
          companyId: company.id,
          type: "marketing_campaign_ready",
          title: `Marketing Campaign ${campaign.campaignNumber} is ready for review`,
          message: `${items.filter((i) => i.kind === "email").length} cold emails and ${items.filter((i) => i.kind === "social").length} social posts were generated. Nothing sends until you approve it.`,
          relatedType: "marketing_campaign",
          relatedId: campaign.id,
        });
      } catch (genErr) {
        // Generation failed — release the day claim (only if it is still
        // ours) so a later 15-minute tick retries today instead of losing
        // the whole day. The claim/release pair stays race-safe because
        // both updates are guarded on the current column value.
        console.error(`[Marketing] Auto-run generation failed for company ${company.id}:`, genErr);
        await db
          .update(companiesTable)
          .set({ marketingLastAutoRunDate: company.lastRun ?? null })
          .where(
            and(
              eq(companiesTable.id, company.id),
              eq(companiesTable.marketingLastAutoRunDate, today),
            ),
          )
          .catch((releaseErr) =>
            console.error(`[Marketing] Failed to release auto-run claim for company ${company.id}:`, releaseErr),
          );
      }
    } catch (err) {
      console.error(`[Marketing] Auto-run failed for company ${company.id}:`, err);
    }
  }
}

export default router;
