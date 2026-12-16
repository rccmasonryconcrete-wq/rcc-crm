import { describe, it, expect, beforeEach, vi } from "vitest";
import express, { type Express, type Request, type Response, type NextFunction } from "express";
import request from "supertest";

vi.mock("@workspace/db", async () => {
  const actual = await vi.importActual<typeof import("@workspace/db")>("@workspace/db");
  const { mockDb } = await import("../test/dbMock");
  return { ...actual, db: mockDb };
});

const generateMarketingCampaign = vi.fn<(...args: any[]) => any>();
const regenerateMarketingItem = vi.fn<(...args: any[]) => any>();
vi.mock("../lib/marketingGeneration", async () => {
  const actual = await vi.importActual<typeof import("../lib/marketingGeneration")>(
    "../lib/marketingGeneration",
  );
  return {
    ...actual,
    generateMarketingCampaign: (...args: unknown[]) => generateMarketingCampaign(...args),
    regenerateMarketingItem: (...args: unknown[]) => regenerateMarketingItem(...args),
  };
});

const buildCampaignPdf = vi.fn<(...args: any[]) => any>(async () => Buffer.from("pdf"));
vi.mock("../lib/marketingPdf", () => ({
  buildCampaignPdf: (...args: unknown[]) => buildCampaignPdf(...args),
}));

const uploadFileToMarketingFolder = vi.fn<(...args: any[]) => any>();
vi.mock("../lib/googleDrive", () => ({
  uploadFileToMarketingFolder: (...args: unknown[]) => uploadFileToMarketingFolder(...args),
}));

const sendOutlookEmail = vi.fn<(...args: any[]) => any>();
const isOutlookConfigured = vi.fn<(...args: any[]) => any>(async () => true);
const findLatestReplyFromSender = vi.fn<(...args: any[]) => any>(async () => null);
vi.mock("../lib/outlookClient", () => ({
  sendOutlookEmail: (...args: unknown[]) => sendOutlookEmail(...args),
  isOutlookConfigured: () => isOutlookConfigured(),
  findLatestReplyFromSender: (...args: unknown[]) => findLatestReplyFromSender(...args),
}));

const metaConfigured = vi.fn(() => false);
const linkedinConfigured = vi.fn(() => false);
const getToken = vi.fn<(...args: any[]) => any>(async () => null);
const deleteToken = vi.fn<(...args: any[]) => any>(async () => undefined);
const selectMetaPage = vi.fn<(...args: any[]) => any>();
const publishFacebookPost = vi.fn<(...args: any[]) => any>();
const publishLinkedinPost = vi.fn<(...args: any[]) => any>();
vi.mock("../lib/marketingSocial", async () => {
  // Pure helpers (pending-page parsing, reconnect detection, error class)
  // run for real so the connections payload is exercised end to end.
  const actual = await vi.importActual<typeof import("../lib/marketingSocial")>(
    "../lib/marketingSocial",
  );
  return {
    metaPendingPages: actual.metaPendingPages,
    metaNeedsReconnect: actual.metaNeedsReconnect,
    MetaConnectError: actual.MetaConnectError,
    metaConfigured: () => metaConfigured(),
    linkedinConfigured: () => linkedinConfigured(),
    getToken: (...args: unknown[]) => getToken(...args),
    deleteToken: (...args: unknown[]) => deleteToken(...args),
    metaAuthUrl: vi.fn(() => "https://meta.example/auth"),
    linkedinAuthUrl: vi.fn(() => "https://linkedin.example/auth"),
    completeMetaConnect: vi.fn(),
    completeLinkedinConnect: vi.fn(),
    selectMetaPage: (...args: unknown[]) => selectMetaPage(...args),
    publishFacebookPost: (...args: unknown[]) => publishFacebookPost(...args),
    publishInstagramPost: vi.fn(),
    publishLinkedinPost: (...args: unknown[]) => publishLinkedinPost(...args),
  };
});

import marketingRouter, { runMarketingReplySweep } from "./marketing";
import {
  queueDbResults,
  queueDbError,
  resetDbQueue,
  dbOperations,
  transactionCalls,
} from "../test/dbMock";

type FakeUser = { id: string; companyId: number | null };

function buildApp(user: FakeUser | null = { id: "admin:1", companyId: 42 }): Express {
  const app = express();
  app.use(express.json());
  app.use((req: Request, _res: Response, next: NextFunction) => {
    if (user) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (req as any).user = user;
    }
    next();
  });
  app.use(marketingRouter);
  return app;
}

const companyRow = { id: 42, emailAngleIdx: 0, socialAngleIdx: 0 };

function generatedPayload() {
  return {
    prospects: [
      {
        companyName: "Lakeside Builders",
        contactPerson: "Sam",
        location: "McHenry, IL",
        email: "sam@lakeside.example",
        description: "GC",
        lowConfidence: false,
      },
      {
        companyName: "Old Prospect LLC",
        contactPerson: null,
        location: null,
        email: null,
        description: null,
        lowConfidence: true,
      },
      {
        companyName: "Fox Valley Masonry",
        contactPerson: "Kim",
        location: "Crystal Lake, IL",
        email: "kim@foxvalley.example",
        description: "Masonry sub",
        lowConfidence: false,
      },
    ],
    emails: [
      { prospectCompany: "Lakeside Builders", subject: "Hello", body: "Hi Sam" },
      { prospectCompany: "Old Prospect LLC", subject: "Hey", body: "Hi" },
      { prospectCompany: "Fox Valley Masonry", subject: "Hi", body: "Hi Kim" },
    ],
    socialPosts: [
      { platform: "facebook", content: "FB post", hashtags: ["masonry"] },
      { platform: "instagram", content: "IG post", hashtags: [] },
      { platform: "linkedin", content: "LI post", hashtags: ["concrete"] },
    ],
  };
}

const campaignRow = {
  id: 7,
  companyId: 42,
  campaignNumber: 3,
  runDate: "2026-07-22",
  source: "manual",
  driveStatus: "pending",
  driveLink: null,
  driveError: null,
};

function emailItem(overrides: Record<string, unknown> = {}) {
  return {
    id: 100,
    campaignId: 7,
    companyId: 42,
    kind: "email",
    platform: null,
    prospectCompany: "Lakeside Builders",
    prospectEmail: "sam@lakeside.example",
    subject: "Hello",
    content: "Hi Sam",
    hashtags: [],
    status: "pending",
    errorMessage: null,
    ...overrides,
  };
}

beforeEach(() => {
  resetDbQueue();
  vi.clearAllMocks();
  isOutlookConfigured.mockResolvedValue(true);
  getToken.mockResolvedValue(null);
  metaConfigured.mockReturnValue(false);
  linkedinConfigured.mockReturnValue(false);
  uploadFileToMarketingFolder.mockResolvedValue({
    driveFileId: "f1",
    webViewLink: "https://drive.example/f1",
  });
});

describe("marketing routes", () => {
  it("returns 403 for worker-token principals", async () => {
    const app = buildApp({ id: "worker:9", companyId: 42 });
    const res = await request(app).get("/marketing/campaigns");
    expect(res.status).toBe(403);
  });

  it("POST /marketing/run dedupes prospects, regenerates to reach 3/3, and archives to Drive", async () => {
    // First generation loses "Old Prospect LLC" to the dedupe log (1 fresh);
    // the bounded regeneration loop calls Claude again with an updated
    // exclusion list to top up to exactly 3 fresh prospect+email pairs.
    generateMarketingCampaign
      .mockResolvedValueOnce(generatedPayload())
      .mockResolvedValueOnce({
        prospects: [
          { companyName: "River Concrete Co", contactPerson: "Ana", location: "Volo, IL", email: "ana@river.example", description: "GC", lowConfidence: false },
          { companyName: "Lakeside Builders", contactPerson: "Sam", location: "McHenry, IL", email: "sam@lakeside.example", description: "GC", lowConfidence: false }, // dup within run — skipped
        ],
        emails: [
          { prospectCompany: "River Concrete Co", subject: "Hi", body: "Hello Ana" },
          { prospectCompany: "Lakeside Builders", subject: "Hello", body: "Hi Sam" },
        ],
        socialPosts: generatedPayload().socialPosts,
      });
    queueDbResults(
      [companyRow], // company lookup
      [], // company identity (empty → legacy RCC fallback)
      [{ companyName: "Old Prospect LLC", normalizedName: "oldprospect" }], // prior prospects
      [{ id: 1 }], // tx: company row lock (FOR UPDATE) serializes numbering
      [{ max: 2 }], // tx: max campaign number
      [campaignRow], // tx: insert campaign
      [emailItem()], // tx: insert items
      [], // tx: insert prospect log
      [], // tx: update angle rotation
      [], // tx: campaign-cap prune select (nothing beyond the cap)
      [], // archive: company identity for the PDF subtitle
      [], // db.update drive status after archive
    );

    const res = await request(buildApp()).post("/marketing/run").send({});
    expect(res.status).toBe(201);
    expect(res.body.campaign.id).toBe(7);

    // Strict 3/3/3: exactly 3 emails + 3 social posts persisted, and the
    // deduped "Old Prospect LLC" never appears.
    const itemInsert = dbOperations.filter((o) => o.method === "insert")[1];
    const values = itemInsert?.valuesArgs?.[0] as Array<Record<string, unknown>>;
    expect(values).toHaveLength(6);
    const emails = values.filter((v) => v.kind === "email");
    expect(emails).toHaveLength(3);
    expect(values.filter((v) => v.kind === "social")).toHaveLength(3);
    expect(emails.map((v) => v.prospectCompany)).toEqual([
      "Lakeside Builders",
      "Fox Valley Masonry",
      "River Concrete Co",
    ]);

    // Prospect log records all 3 fresh prospects.
    const prospectInsert = dbOperations.filter((o) => o.method === "insert")[2];
    const logged = prospectInsert?.valuesArgs?.[0] as Array<Record<string, unknown>>;
    expect(logged).toHaveLength(3);
    expect(logged[0].normalizedName).toBeTruthy();

    // Second call carried the growing exclusion list.
    expect(generateMarketingCampaign).toHaveBeenCalledTimes(2);
    expect(generateMarketingCampaign.mock.calls[1][0].excludeCompanies).toEqual(
      expect.arrayContaining(["Old Prospect LLC", "Lakeside Builders"]),
    );

    expect(uploadFileToMarketingFolder).toHaveBeenCalledWith(
      42,
      expect.anything(),
      "Marketing Campaign 3 - 2026-07-22.pdf",
      "application/pdf",
    );
  });

  it("POST /marketing/run fails without persisting when 3 fresh prospects can't be produced", async () => {
    // Every attempt returns only already-contacted prospects → after the
    // bounded retry loop the run must error out with NOTHING persisted.
    generateMarketingCampaign.mockResolvedValue(generatedPayload());
    queueDbResults(
      [companyRow],
      [], // company identity
      [
        { companyName: "Old Prospect LLC", normalizedName: "oldprospect" },
        { companyName: "Lakeside Builders", normalizedName: "lakesidebuilders" },
        { companyName: "Fox Valley Masonry", normalizedName: "foxvalleymasonry" },
      ],
    );
    const res = await request(buildApp()).post("/marketing/run").send({});
    expect(res.status).toBe(502);
    expect(generateMarketingCampaign).toHaveBeenCalledTimes(3);
    expect(dbOperations.filter((o) => o.method === "insert")).toHaveLength(0);
    expect(uploadFileToMarketingFolder).not.toHaveBeenCalled();
  });

  it("POST /marketing/run keeps the campaign when Drive archive fails", async () => {
    generateMarketingCampaign.mockResolvedValue(generatedPayload());
    uploadFileToMarketingFolder.mockRejectedValue(new Error("Drive down"));
    queueDbResults(
      [companyRow],
      [], // company identity
      [], // prior prospects
      [{ id: 1 }], // tx: company row lock (FOR UPDATE)
      [{ max: null }],
      [campaignRow],
      [emailItem()],
      [],
      [],
      [], // tx: campaign-cap prune select
      [], // archive: company identity
      [], // db.update drive status = failed
    );
    const res = await request(buildApp()).post("/marketing/run").send({});
    expect(res.status).toBe(201);
    const failUpdate = dbOperations.filter((o) => o.scope === "db" && o.method === "update")[0];
    expect(failUpdate?.setArgs?.[0]).toMatchObject({ driveStatus: "failed", driveError: "Drive down" });
    // Automatic one-time retry before flagging the archive as failed.
    expect(uploadFileToMarketingFolder).toHaveBeenCalledTimes(2);
  });

  it("POST /marketing/run prunes campaigns beyond the newest 5", async () => {
    generateMarketingCampaign.mockResolvedValue(generatedPayload());
    queueDbResults(
      [companyRow],
      [], // company identity
      [], // prior prospects
      [{ id: 1 }], // tx: company row lock (FOR UPDATE)
      [{ max: 7 }],
      [campaignRow],
      [emailItem()],
      [], // tx: insert prospect log
      [], // tx: update angle rotation
      [{ id: 2 }, { id: 3 }], // tx: campaign-cap prune select → two stale campaigns
      [], // tx: delete stale campaigns
      [], // archive: company identity
      [], // db.update drive status after archive
    );
    const res = await request(buildApp()).post("/marketing/run").send({});
    expect(res.status).toBe(201);
    const deletes = dbOperations.filter((o) => o.method === "delete");
    expect(deletes).toHaveLength(1);
    expect(deletes[0].scope).toBe("tx");
  });

  it("GET /marketing/campaigns groups items under campaigns", async () => {
    queueDbResults([campaignRow], [emailItem(), emailItem({ id: 101, kind: "social", platform: "facebook" })]);
    const res = await request(buildApp()).get("/marketing/campaigns");
    expect(res.status).toBe(200);
    expect(res.body).toHaveLength(1);
    expect(res.body[0].items.map((i: { id: number }) => i.id)).toEqual([100, 101]);
  });

  it("approve on a pending email sends via Outlook and marks sent", async () => {
    sendOutlookEmail.mockResolvedValue(undefined);
    queueDbResults([emailItem()], [emailItem({ status: "sent" })]);
    const res = await request(buildApp()).post("/marketing/items/100/approve").send({});
    expect(res.status).toBe(200);
    expect(res.body.status).toBe("sent");
    expect(sendOutlookEmail).toHaveBeenCalledWith(
      expect.objectContaining({ to: "sam@lakeside.example", subject: "Hello", companyId: 42 }),
    );
    // CAN-SPAM footer: physical address + opt-out line in the HTML body.
    const html = (sendOutlookEmail.mock.calls[0][0] as { html: string }).html;
    expect(html).toContain("28932 IL-120 Lakemoor IL");
    expect(html).toContain("unsubscribe");
  });

  it("approve stores the outlook_suspended error code when Microsoft reports a suspension", async () => {
    const raw =
      "Account suspended. Follow the instructions in your Inbox to verify your account. WASCL UserAccount verdict is Suspend, ShowTierUpgrade";
    sendOutlookEmail.mockRejectedValue(new Error(raw));
    queueDbResults(
      [emailItem()],
      [emailItem({ status: "failed", errorMessage: raw, errorCode: "outlook_suspended" })],
    );
    const res = await request(buildApp()).post("/marketing/items/100/approve").send({});
    expect(res.status).toBe(200);
    const update = dbOperations.find((op) => op.method === "update");
    expect(update?.setArgs?.[0]).toMatchObject({
      status: "failed",
      errorMessage: raw,
      errorCode: "outlook_suspended",
    });
  });

  it("approve leaves errorCode null for unrecognized provider errors", async () => {
    sendOutlookEmail.mockRejectedValue(new Error("Mailbox quota exceeded"));
    queueDbResults(
      [emailItem()],
      [emailItem({ status: "failed", errorMessage: "Mailbox quota exceeded" })],
    );
    const res = await request(buildApp()).post("/marketing/items/100/approve").send({});
    expect(res.status).toBe(200);
    const update = dbOperations.find((op) => op.method === "update");
    expect(update?.setArgs?.[0]).toMatchObject({
      status: "failed",
      errorMessage: "Mailbox quota exceeded",
      errorCode: null,
    });
  });

  it("approve on an email with no prospect address fails without sending", async () => {
    queueDbResults(
      [emailItem({ prospectEmail: null })],
      [emailItem({ prospectEmail: null, status: "failed", errorMessage: "No email address" })],
    );
    const res = await request(buildApp()).post("/marketing/items/100/approve").send({});
    expect(res.status).toBe(200);
    expect(res.body.status).toBe("failed");
    expect(sendOutlookEmail).not.toHaveBeenCalled();
  });

  it("approve on an already-sent item returns 409", async () => {
    queueDbResults([emailItem({ status: "sent" })]);
    const res = await request(buildApp()).post("/marketing/items/100/approve").send({});
    expect(res.status).toBe(409);
    expect(sendOutlookEmail).not.toHaveBeenCalled();
  });

  it("approve on a social post without a connection surfaces manual fallback", async () => {
    publishFacebookPost.mockResolvedValue({ ok: false, manual: true, error: "Not connected" });
    const social = emailItem({ kind: "social", platform: "facebook", hashtags: ["masonry"] });
    queueDbResults([social], [{ ...social, status: "manual", errorMessage: "Not connected" }]);
    const res = await request(buildApp()).post("/marketing/items/100/approve").send({});
    expect(res.status).toBe(200);
    expect(res.body.status).toBe("manual");
    // Hashtags are appended to the published text.
    expect(publishFacebookPost).toHaveBeenCalledWith(42, expect.stringContaining("#masonry"));
  });

  it("reject marks a pending item rejected", async () => {
    queueDbResults([emailItem()], [emailItem({ status: "rejected" })]);
    const res = await request(buildApp()).post("/marketing/items/100/reject").send({});
    expect(res.status).toBe(200);
    expect(res.body.status).toBe("rejected");
  });

  it("retry rejects items that are not failed/manual", async () => {
    queueDbResults([emailItem({ status: "pending" })]);
    const res = await request(buildApp()).post("/marketing/items/100/retry").send({});
    expect(res.status).toBe(409);
  });

  it("regenerate replaces content and resets to pending", async () => {
    regenerateMarketingItem.mockResolvedValue({ content: "New body", subject: "New subject", hashtags: [] });
    queueDbResults(
      [emailItem()],
      [], // company identity for the regeneration prompt
      [emailItem({ content: "New body", subject: "New subject" })],
    );
    const res = await request(buildApp()).post("/marketing/items/100/regenerate").send({});
    expect(res.status).toBe(200);
    expect(res.body.content).toBe("New body");
    const update = dbOperations.filter((o) => o.method === "update")[0];
    expect(update?.setArgs?.[0]).toMatchObject({ status: "pending", errorMessage: null });
  });

  it("archive retry re-uploads and returns the refreshed campaign", async () => {
    queueDbResults(
      [{ ...campaignRow, driveStatus: "failed" }],
      [emailItem()],
      [], // archive: company identity
      [], // update after successful upload
      [{ ...campaignRow, driveStatus: "saved", driveLink: "https://drive.example/f1" }],
    );
    const res = await request(buildApp()).post("/marketing/campaigns/7/archive").send({});
    expect(res.status).toBe(200);
    expect(res.body.driveStatus).toBe("saved");
    expect(uploadFileToMarketingFolder).toHaveBeenCalled();
  });

  it("PUT /marketing/settings validates the time format", async () => {
    const res = await request(buildApp()).put("/marketing/settings").send({ autoRunTime: "25:99" });
    expect(res.status).toBe(400);
  });

  it("PUT /marketing/settings updates auto-run fields", async () => {
    queueDbResults([{ autoRunEnabled: true, autoRunTime: "08:30", lastAutoRunDate: null }]);
    const res = await request(buildApp())
      .put("/marketing/settings")
      .send({ autoRunEnabled: true, autoRunTime: "08:30" });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ autoRunEnabled: true, autoRunTime: "08:30" });
  });

  it("GET /marketing/connections reports configured/connected state", async () => {
    metaConfigured.mockReturnValue(true);
    getToken.mockImplementation(async (_companyId: unknown, platform: unknown) =>
      platform === "meta"
        ? { accountLabel: "RCC Page", meta: { igUserId: "ig1" } }
        : null,
    );
    const res = await request(buildApp()).get("/marketing/connections");
    expect(res.status).toBe(200);
    expect(res.body.outlook.connected).toBe(true);
    expect(res.body.meta).toMatchObject({
      configured: true,
      connected: true,
      accountLabel: "RCC Page",
      instagramLinked: true,
    });
    expect(res.body.linkedin).toMatchObject({ configured: false, connected: false });
  });

  it("GET /marketing/connections enriches the meta payload with page name, expiry, and reconnect state", async () => {
    metaConfigured.mockReturnValue(true);
    const expiresAt = new Date(Date.now() - 60_000); // fully expired
    getToken.mockImplementation(async (_companyId: unknown, platform: unknown) =>
      platform === "meta"
        ? {
            accountLabel: "RCC Page (Facebook only — no linked Instagram Business account)",
            meta: { pageId: "p1", pageName: "RCC Page" }, // no pageTokenEnc → must reconnect
            expiresAt,
          }
        : null,
    );
    const res = await request(buildApp()).get("/marketing/connections");
    expect(res.status).toBe(200);
    expect(res.body.meta).toMatchObject({
      configured: true,
      connected: true,
      pageName: "RCC Page",
      instagramLinked: false,
      needsReconnect: true,
      tokenExpiresAt: expiresAt.toISOString(),
      pendingPages: [],
    });
  });

  it("GET /marketing/connections reports a pending multi-Page selection as not connected", async () => {
    metaConfigured.mockReturnValue(true);
    const candidates = [
      { id: "p1", name: "Page One", igLinked: true },
      { id: "p2", name: "Page Two", igLinked: false },
    ];
    getToken.mockImplementation(async (_companyId: unknown, platform: unknown) =>
      platform === "meta"
        ? { accountLabel: null, meta: { pendingPages: JSON.stringify(candidates) }, expiresAt: null }
        : null,
    );
    const res = await request(buildApp()).get("/marketing/connections");
    expect(res.status).toBe(200);
    expect(res.body.meta.connected).toBe(false);
    expect(res.body.meta.pendingPages).toEqual(candidates);
  });

  it("POST /marketing/connections/meta/select-page finalizes the chosen Page", async () => {
    selectMetaPage.mockResolvedValue({ label: "Page Two (Facebook + Instagram)" });
    const res = await request(buildApp())
      .post("/marketing/connections/meta/select-page")
      .send({ pageId: "p2" });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true, label: "Page Two (Facebook + Instagram)" });
    expect(selectMetaPage).toHaveBeenCalledWith(42, "p2");
  });

  it("POST /marketing/connections/meta/select-page rejects a missing pageId", async () => {
    const res = await request(buildApp()).post("/marketing/connections/meta/select-page").send({});
    expect(res.status).toBe(400);
    expect(selectMetaPage).not.toHaveBeenCalled();
  });

  it("POST /marketing/connections/meta/select-page maps structured connect errors to status codes", async () => {
    const { MetaConnectError } = await import("../lib/marketingSocial");
    selectMetaPage.mockRejectedValueOnce(new MetaConnectError("no_pending_selection", "no pending"));
    const conflict = await request(buildApp())
      .post("/marketing/connections/meta/select-page")
      .send({ pageId: "p1" });
    expect(conflict.status).toBe(409);
    expect(conflict.body.code).toBe("no_pending_selection");

    selectMetaPage.mockRejectedValueOnce(new MetaConnectError("page_not_found", "gone"));
    const missing = await request(buildApp())
      .post("/marketing/connections/meta/select-page")
      .send({ pageId: "p9" });
    expect(missing.status).toBe(404);
    expect(missing.body.code).toBe("page_not_found");
  });

  it("DELETE /marketing/connections/meta removes the stored token", async () => {
    const res = await request(buildApp()).delete("/marketing/connections/meta");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true });
    expect(deleteToken).toHaveBeenCalledWith(42, "meta");
  });

  it("DELETE /marketing/connections/:platform rejects unknown platforms", async () => {
    const res = await request(buildApp()).delete("/marketing/connections/tiktok");
    expect(res.status).toBe(400);
    expect(deleteToken).not.toHaveBeenCalled();
  });

  it("GET /marketing/stats returns per-angle sent/replied counts, replied-first", async () => {
    queueDbResults([
      { angle: "local-projects", sent: "4", replied: "0" },
      { angle: "quality-craftsmanship", sent: "6", replied: "2" },
      { angle: null, sent: "1", replied: "0" }, // legacy rows without an angle are hidden
      { angle: "no-sends-yet", sent: "0", replied: "0" },
    ]);
    const res = await request(buildApp()).get("/marketing/stats");
    expect(res.status).toBe(200);
    expect(res.body).toEqual([
      { angle: "quality-craftsmanship", sent: 6, replied: 2 },
      { angle: "local-projects", sent: 4, replied: 0 },
    ]);
  });

  it("reply sweep stamps repliedAt only on items sent before the reply arrived", async () => {
    const replyTime = new Date("2026-07-28T15:00:00Z");
    findLatestReplyFromSender.mockResolvedValue(replyTime);
    queueDbResults(
      [
        // Same prospect address, one email sent before the reply and one after.
        { id: 100, companyId: 42, prospectCompany: "Lakeside Builders", prospectEmail: "Sam@Lakeside.example", publishedAt: new Date("2026-07-27T12:00:00Z") },
        { id: 105, companyId: 42, prospectCompany: "Lakeside Builders", prospectEmail: "sam@lakeside.example", publishedAt: new Date("2026-07-29T09:00:00Z") },
      ],
      [{ id: 100 }], // guarded update stamps repliedAt for item 100
      [], // notification insert
    );
    await runMarketingReplySweep();
    // One Graph query per distinct (case-insensitive) address.
    expect(findLatestReplyFromSender).toHaveBeenCalledTimes(1);
    expect(findLatestReplyFromSender).toHaveBeenCalledWith({
      fromAddress: "sam@lakeside.example",
      since: new Date("2026-07-27T12:00:00Z"),
    });
    const updates = dbOperations.filter((o) => o.method === "update");
    expect(updates).toHaveLength(1);
    expect(updates[0]?.setArgs?.[0]).toEqual({ repliedAt: replyTime });
    // First-time reply → exactly one admin notification linking to Marketing.
    const inserts = dbOperations.filter((o) => o.method === "insert");
    expect(inserts).toHaveLength(1);
    expect(inserts[0]?.valuesArgs?.[0]).toMatchObject({
      companyId: 42,
      type: "marketing_reply",
      title: "Lakeside Builders replied to your cold email",
      relatedType: "marketing_item",
      relatedId: 100,
    });
  });

  it("reply sweep does not notify again when repliedAt was already stamped", async () => {
    const replyTime = new Date("2026-07-28T15:00:00Z");
    findLatestReplyFromSender.mockResolvedValue(replyTime);
    queueDbResults(
      [
        { id: 100, companyId: 42, prospectCompany: "Lakeside Builders", prospectEmail: "sam@lakeside.example", publishedAt: new Date("2026-07-27T12:00:00Z") },
      ],
      [], // guarded update matched no rows (another sweep already stamped it)
    );
    await runMarketingReplySweep();
    expect(dbOperations.filter((o) => o.method === "insert")).toHaveLength(0);
  });

  it("reply sweep rolls the stamp and notification into one transaction so an insert failure can retry later", async () => {
    const replyTime = new Date("2026-07-28T15:00:00Z");
    findLatestReplyFromSender.mockResolvedValue(replyTime);
    queueDbResults(
      [
        { id: 100, companyId: 42, prospectCompany: "Lakeside Builders", prospectEmail: "sam@lakeside.example", publishedAt: new Date("2026-07-27T12:00:00Z") },
      ],
      [{ id: 100 }], // guarded update claims the stamp…
    );
    queueDbError(new Error("insert failed")); // …but the notification insert blows up
    // The transaction rejects (rolling back the stamp in real Postgres) and
    // the per-address catch keeps the sweep alive instead of crashing it.
    await expect(runMarketingReplySweep()).resolves.toBeUndefined();
    // Both statements ran inside the transaction scope, not as separate
    // auto-committed db.* calls — that's what makes the rollback possible.
    expect(transactionCalls).toHaveLength(1);
    const update = dbOperations.find((o) => o.method === "update");
    const insert = dbOperations.find((o) => o.method === "insert");
    expect(update?.scope).toBe("tx");
    expect(insert?.scope).toBe("tx");
  });

  it("reply sweep does nothing when no reply is found or Outlook is offline", async () => {
    findLatestReplyFromSender.mockResolvedValue(null);
    queueDbResults([
      { id: 100, prospectEmail: "sam@lakeside.example", publishedAt: new Date("2026-07-27T12:00:00Z") },
    ]);
    await runMarketingReplySweep();
    expect(dbOperations.filter((o) => o.method === "update")).toHaveLength(0);

    // Outlook not configured → no mailbox queries at all.
    resetDbQueue();
    vi.clearAllMocks();
    isOutlookConfigured.mockRejectedValue(new Error("not connected"));
    await runMarketingReplySweep();
    expect(findLatestReplyFromSender).not.toHaveBeenCalled();
  });

  it("oauth start returns 409 when platform credentials are missing", async () => {
    const res = await request(buildApp()).get(
      "/marketing/oauth/meta/start?redirectUri=https://app.example/cb",
    );
    expect(res.status).toBe(409);
  });

  it("oauth start returns the provider auth URL when configured", async () => {
    metaConfigured.mockReturnValue(true);
    const res = await request(buildApp()).get(
      "/marketing/oauth/meta/start?redirectUri=https://app.example/cb&returnTo=https://app.example/marketing",
    );
    expect(res.status).toBe(200);
    expect(res.body.url).toBe("https://meta.example/auth");
  });
});
