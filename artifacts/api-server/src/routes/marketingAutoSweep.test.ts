import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

vi.mock("@workspace/db", async () => {
  const actual = await vi.importActual<typeof import("@workspace/db")>("@workspace/db");
  const { mockDb } = await import("../test/dbMock");
  return { ...actual, db: mockDb };
});

const generateMarketingCampaign = vi.fn<(...args: any[]) => any>();
vi.mock("../lib/marketingGeneration", async () => {
  const actual = await vi.importActual<typeof import("../lib/marketingGeneration")>(
    "../lib/marketingGeneration",
  );
  return {
    ...actual,
    generateMarketingCampaign: (...args: unknown[]) => generateMarketingCampaign(...args),
    regenerateMarketingItem: vi.fn(),
  };
});

const buildCampaignPdf = vi.fn<(...args: any[]) => any>(async () => Buffer.from("pdf"));
vi.mock("../lib/marketingPdf", () => ({
  buildCampaignPdf: (...args: unknown[]) => buildCampaignPdf(...args),
}));

const uploadFileToMarketingFolder = vi.fn<(...args: any[]) => any>(async () => ({
  driveFileId: "f1",
  webViewLink: "https://drive.example/f1",
}));
vi.mock("../lib/googleDrive", () => ({
  uploadFileToMarketingFolder: (...args: unknown[]) => uploadFileToMarketingFolder(...args),
}));

vi.mock("../lib/outlookClient", () => ({
  sendOutlookEmail: vi.fn(),
  isOutlookConfigured: vi.fn(async () => true),
}));

vi.mock("../lib/marketingSocial", () => ({
  metaConfigured: () => false,
  linkedinConfigured: () => false,
  getToken: vi.fn(async () => null),
  deleteToken: vi.fn(),
  metaAuthUrl: vi.fn(() => "https://meta.example/auth"),
  linkedinAuthUrl: vi.fn(() => "https://linkedin.example/auth"),
  completeMetaConnect: vi.fn(),
  completeLinkedinConnect: vi.fn(),
  publishFacebookPost: vi.fn(),
  publishInstagramPost: vi.fn(),
  publishLinkedinPost: vi.fn(),
}));

import { runMarketingAutoSweep } from "./marketing";
import { queueDbResults, resetDbQueue, dbOperations } from "../test/dbMock";

// Freeze the clock at 12:00 Eastern (16:00 UTC during EDT) so the
// Eastern-date and HH:MM gates in the sweep are deterministic.
const FROZEN_NOW = new Date("2026-07-29T16:00:00Z");
const TODAY_EASTERN = "2026-07-29";

const sweepCompany = (overrides: Record<string, unknown> = {}) => ({
  id: 42,
  autoRunTime: "07:00",
  lastRun: null,
  ...overrides,
});

// Rows consumed by runMarketingCampaignForCompany's own company lookup.
const companyRow = { id: 42, emailAngleIdx: 0, socialAngleIdx: 0 };

function generatedPayload() {
  return {
    prospects: [
      { companyName: "Lakeside Builders", contactPerson: "Sam", location: "McHenry, IL", email: "sam@lakeside.example", description: "GC", lowConfidence: false },
      { companyName: "Old Prospect LLC", contactPerson: null, location: null, email: null, description: null, lowConfidence: true },
      { companyName: "Fox Valley Masonry", contactPerson: "Kim", location: "Crystal Lake, IL", email: "kim@foxvalley.example", description: "Masonry sub", lowConfidence: false },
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
  runDate: TODAY_EASTERN,
  source: "auto",
  driveStatus: "pending",
  driveLink: null,
  driveError: null,
};

// Items as returned from the insert — the sweep counts kinds for the
// notification message.
const insertedItems = [
  { id: 100, kind: "email" },
  { id: 101, kind: "email" },
  { id: 102, kind: "email" },
  { id: 103, kind: "social" },
  { id: 104, kind: "social" },
  { id: 105, kind: "social" },
];

/** Queue the db results consumed by one successful campaign generation
 * (everything after the sweep's claim update). */
function queueSuccessfulRun() {
  queueDbResults(
    [companyRow], // company lookup inside runMarketingCampaignForCompany
    [], // company identity (white-label branding)
    [], // prior prospects (none contacted yet)
    [{ id: 42 }], // tx: company row lock
    [{ max: 2 }], // tx: max campaign number
    [campaignRow], // tx: insert campaign
    insertedItems, // tx: insert items
    [], // tx: insert prospect log
    [], // tx: update angle rotation
    [], // tx: campaign-cap prune select (nothing beyond the cap)
    [], // archive: company identity for the PDF subtitle
    [], // db.update drive status after archive
    [], // insert notification
  );
}

beforeEach(() => {
  resetDbQueue();
  vi.clearAllMocks();
  vi.useFakeTimers({ toFake: ["Date"], now: FROZEN_NOW });
  generateMarketingCampaign.mockResolvedValue(generatedPayload());
  uploadFileToMarketingFolder.mockResolvedValue({
    driveFileId: "f1",
    webViewLink: "https://drive.example/f1",
  });
});

afterEach(() => {
  vi.useRealTimers();
});

describe("runMarketingAutoSweep", () => {
  it("runs once for an enabled, due company: claims today's date, generates, and notifies", async () => {
    queueDbResults([sweepCompany()], [{ id: 42 }]); // sweep select + successful claim
    queueSuccessfulRun();

    await runMarketingAutoSweep();

    // The sweep select filters on the enabled flag at the DB level.
    const sweepSelect = dbOperations.find((o) => o.method === "select");
    expect(sweepSelect?.whereArgs).toHaveLength(1);

    // Claim-first: the very first write stamps marketing_last_auto_run_date
    // to today's Eastern date, BEFORE generation starts.
    const updates = dbOperations.filter((o) => o.method === "update");
    expect(updates[0].setArgs?.[0]).toEqual({ marketingLastAutoRunDate: TODAY_EASTERN });

    expect(generateMarketingCampaign).toHaveBeenCalledTimes(1);

    // Completion notification created with the generated counts.
    const inserts = dbOperations.filter((o) => o.method === "insert");
    const notifValues = inserts[inserts.length - 1].valuesArgs?.[0] as Record<string, unknown>;
    expect(notifValues.type).toBe("marketing_campaign_ready");
    expect(notifValues.companyId).toBe(42);
    expect(notifValues.relatedId).toBe(7);
    expect(notifValues.message).toContain("3 cold emails");
    expect(notifValues.message).toContain("3 social posts");
  });

  it("does nothing when no enabled companies are returned", async () => {
    queueDbResults([]); // sweep select → no enabled companies
    await runMarketingAutoSweep();
    expect(generateMarketingCampaign).not.toHaveBeenCalled();
    expect(dbOperations.filter((o) => o.method === "update")).toHaveLength(0);
    expect(dbOperations.filter((o) => o.method === "insert")).toHaveLength(0);
  });

  it("skips a company that already ran today (second cron tick is a no-op)", async () => {
    queueDbResults([sweepCompany({ lastRun: TODAY_EASTERN })]);
    await runMarketingAutoSweep();
    expect(generateMarketingCampaign).not.toHaveBeenCalled();
    expect(dbOperations.filter((o) => o.method === "update")).toHaveLength(0);
    expect(dbOperations.filter((o) => o.method === "insert")).toHaveLength(0);
  });

  it("respects the time gate: a company scheduled later today is not run yet", async () => {
    // Frozen clock is 12:00 Eastern; auto-run is set for 13:30.
    queueDbResults([sweepCompany({ autoRunTime: "13:30" })]);
    await runMarketingAutoSweep();
    expect(generateMarketingCampaign).not.toHaveBeenCalled();
    expect(dbOperations.filter((o) => o.method === "update")).toHaveLength(0);
  });

  it("runs when the auto-run time has passed and a stale lastRun date is set", async () => {
    queueDbResults([sweepCompany({ autoRunTime: "12:00", lastRun: "2026-07-28" })], [{ id: 42 }]);
    queueSuccessfulRun();
    await runMarketingAutoSweep();
    expect(generateMarketingCampaign).toHaveBeenCalledTimes(1);
  });

  it("does not generate when the guarded claim update wins nothing (another tick claimed first)", async () => {
    // The select saw lastRun=yesterday, but by the time the guarded UPDATE
    // runs, a concurrent sweep already stamped today → 0 rows returned.
    queueDbResults([sweepCompany({ lastRun: "2026-07-28" })], []); // claim returns no rows
    await runMarketingAutoSweep();
    expect(generateMarketingCampaign).not.toHaveBeenCalled();
    expect(dbOperations.filter((o) => o.method === "insert")).toHaveLength(0);
    // Exactly one update was attempted (the claim), nothing else.
    expect(dbOperations.filter((o) => o.method === "update")).toHaveLength(1);
  });

  it("releases the day claim when generation fails so a later tick can retry today", async () => {
    generateMarketingCampaign.mockRejectedValue(new Error("Claude is down"));
    queueDbResults(
      [sweepCompany({ lastRun: "2026-07-28" })],
      [{ id: 42 }], // claim succeeds
      [companyRow], // company lookup
      [], // prior prospects
      [], // release-claim update
    );

    await runMarketingAutoSweep();

    const updates = dbOperations.filter((o) => o.method === "update");
    expect(updates).toHaveLength(2);
    // Claim stamped today first…
    expect(updates[0].setArgs?.[0]).toEqual({ marketingLastAutoRunDate: TODAY_EASTERN });
    // …then released back to the pre-claim value so today can be retried.
    expect(updates[1].setArgs?.[0]).toEqual({ marketingLastAutoRunDate: "2026-07-28" });
    // No campaign and no notification were persisted.
    expect(dbOperations.filter((o) => o.method === "insert")).toHaveLength(0);
  });

  it("keeps sweeping remaining companies when one company's run throws", async () => {
    generateMarketingCampaign
      .mockRejectedValueOnce(new Error("boom"))
      .mockResolvedValueOnce(generatedPayload());
    queueDbResults(
      [sweepCompany({ id: 1 }), sweepCompany({ id: 2 })],
      // company 1: claim, lookup, identity, prospects, release
      [{ id: 1 }],
      [{ ...companyRow, id: 1 }],
      [], // company identity
      [],
      [],
      // company 2: claim + full successful run
      [{ id: 2 }],
    );
    queueSuccessfulRun();

    await runMarketingAutoSweep();

    // Second company still generated and got its notification.
    expect(generateMarketingCampaign).toHaveBeenCalledTimes(2);
    const inserts = dbOperations.filter((o) => o.method === "insert");
    const notifValues = inserts[inserts.length - 1].valuesArgs?.[0] as Record<string, unknown>;
    expect(notifValues.type).toBe("marketing_campaign_ready");
  });
});
