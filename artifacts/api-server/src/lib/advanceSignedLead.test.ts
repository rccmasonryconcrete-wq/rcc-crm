import { describe, it, expect, beforeEach, vi } from "vitest";

vi.mock("@workspace/db", async () => {
  const actual = await vi.importActual<typeof import("@workspace/db")>("@workspace/db");
  const { mockDb } = await import("../test/dbMock");
  return { ...actual, db: mockDb };
});

import {
  advanceSignedLead,
  ensureJobForLead,
  backfillInappSignedStuckLeads,
} from "./advanceSignedLead";
import { jobsTable, leadsTable, notificationsTable } from "@workspace/db";
import { queueDbResults, resetDbQueue, dbOperations } from "../test/dbMock";

const COMPANY_ID = 42;
const CLIENT_ID = 88;
const LEAD_ID = 901;

const signedEstimate = {
  id: 4576,
  companyId: COMPANY_ID,
  estimateNumber: "RCC 7001",
  clientId: CLIENT_ID,
};

const signingClient = { email: "jane@example.com", phone: "555-0001" };

// The lead row ensureJobForLead loads before it decides whether to create a
// job. `convertedToClientId` is the gate — present means a job folder is owed.
function leadRow(overrides: Record<string, unknown> = {}) {
  return {
    id: LEAD_ID,
    firstName: "Jane",
    lastName: "Doe",
    rccNumber: "RCC 7001",
    address: "1 Main St",
    notes: null,
    convertedToClientId: CLIENT_ID,
    ...overrides,
  };
}

function jobInserts() {
  return dbOperations.filter(
    (o) => o.method === "insert" && o.table === jobsTable,
  );
}

describe("advanceSignedLead — ensures the RTP job folder is created", () => {
  beforeEach(() => {
    resetDbQueue();
  });

  it("advancing a signed lead with a clientId inserts exactly one job row", async () => {
    // DB sequence for the rcc-tier advance + ensureJobForLead:
    //   1. findSignedLeadMatch tier-1 rcc select leads → [lead]   (movable)
    //   2. update leads (move to rtp)                  → []
    //   3. ensureJobForLead select lead                → [lead row]
    //   4. ensureJobForLead select existing job        → []        (none yet)
    //   5. ensureJobForLead insert job                 → []
    queueDbResults(
      [{ id: LEAD_ID }],
      [],
      [leadRow()],
      [],
      [],
    );

    const result = await advanceSignedLead(signedEstimate, signingClient);

    expect(result.movedCount).toBe(1);
    expect(result.matchedTier).toBe("rcc");

    // Exactly one job row is created so the signed lead surfaces on the RTP
    // page with a folder for its checklist data.
    expect(jobInserts()).toHaveLength(1);
    expect(jobInserts()[0]?.valuesArgs?.[0]).toMatchObject({
      companyId: COMPANY_ID,
      clientId: CLIENT_ID,
      status: "scheduled",
    });
  });

  it("is idempotent: a second ensureJobForLead call with a live job does not create a duplicate", async () => {
    // First call: no existing job → inserts one.
    //   1. select lead          → [lead row]
    //   2. select existing job  → []
    //   3. insert job           → []
    queueDbResults([leadRow()], [], []);
    await ensureJobForLead(COMPANY_ID, LEAD_ID);
    expect(jobInserts()).toHaveLength(1);

    // Second call: the live job already exists → dedups, no second insert.
    //   1. select lead          → [lead row]
    //   2. select existing job  → [job]   (already there)
    queueDbResults([leadRow()], [{ id: 555 }]);
    await ensureJobForLead(COMPANY_ID, LEAD_ID);

    expect(jobInserts()).toHaveLength(1);
  });

  it("is a no-op when the lead has no convertedToClientId", async () => {
    // The lead exists but was never converted to a client. The jobs table
    // requires a clientId, so ensureJobForLead must bail before touching it.
    //   1. select lead → [lead row with convertedToClientId: null]
    queueDbResults([leadRow({ convertedToClientId: null })]);

    await ensureJobForLead(COMPANY_ID, LEAD_ID);

    // No existing-job lookup and no insert: the only table touched is leads.
    expect(jobInserts()).toHaveLength(0);
    expect(dbOperations.some((o) => o.table === jobsTable)).toBe(false);
    expect(dbOperations.some((o) => o.table === leadsTable)).toBe(true);
  });
});

// A candidate estimate row as the backfill's LIKE query returns it — with a
// real, parseable clientSignature in its quote-data notes so the JSON
// re-check inside the backfill accepts it.
function candidateEstimate(overrides: Record<string, unknown> = {}) {
  return {
    id: 4576,
    estimateNumber: "RCC 7001",
    clientId: CLIENT_ID,
    companyId: COMPANY_ID,
    notes: JSON.stringify({ clientSignature: "data:image/png;base64,AAAA" }),
    ...overrides,
  };
}

describe("backfillInappSignedStuckLeads — one-time repair never guesses", () => {
  beforeEach(() => {
    resetDbQueue();
  });

  it("skips an ambiguous fallback match (>1 'new' lead): no lead UPDATE, raises a lead_advance_ambiguous notification", async () => {
    // The estimate has an rcc number but no rcc-linked lead, and its client
    // has TWO "new" leads — the fallback tier can't safely pick one. The
    // backfill runs across all companies on deploy, so guessing here would be
    // especially damaging: it must skip the move and flag it for a human.
    //   1. backfill select candidate estimates          → [estimate]
    //   2. backfill select client (email/phone tier)    → [client]
    //   3. findSignedLeadMatch tier-1 rcc select leads  → []   (no rcc match)
    //   4. tier-2 client-id select leads                → [2]  (ambiguous)
    //   5. insert notifications (lead_advance_ambiguous)→ []
    queueDbResults(
      [candidateEstimate()],
      [signingClient],
      [],
      [{ id: 901 }, { id: 902 }],
      [],
    );

    await backfillInappSignedStuckLeads();

    // No lead was moved — an ambiguous match must never flip a stage.
    expect(
      dbOperations.some((o) => o.method === "update" && o.table === leadsTable),
    ).toBe(false);

    // The ambiguity is surfaced as a notification instead of a silent guess.
    const ambiguousNotif = dbOperations.find(
      (o) =>
        o.method === "insert" &&
        o.table === notificationsTable &&
        (o.valuesArgs?.[0] as { type?: string } | undefined)?.type ===
          "lead_advance_ambiguous",
    );
    expect(ambiguousNotif).toBeDefined();
    expect(ambiguousNotif?.valuesArgs?.[0]).toMatchObject({
      companyId: COMPANY_ID,
      type: "lead_advance_ambiguous",
      relatedType: "estimate",
      relatedId: 4576,
    });
  });

  it("moves a single-match candidate to rtp (happy path)", async () => {
    // The estimate's rcc number links exactly one "new" lead — unambiguous,
    // so the backfill advances it to rtp and provisions its job folder.
    //   1. backfill select candidate estimates          → [estimate]
    //   2. backfill select client (email/phone tier)    → [client]
    //   3. findSignedLeadMatch tier-1 rcc select leads  → [lead]  (movable)
    //   4. update leads (move to rtp)                   → []
    //   5. ensureJobForLead select lead                 → [lead row]
    //   6. ensureJobForLead select existing job         → []       (none)
    //   7. ensureJobForLead insert job                  → []
    queueDbResults(
      [candidateEstimate()],
      [signingClient],
      [{ id: LEAD_ID }],
      [],
      [leadRow()],
      [],
      [],
    );

    await backfillInappSignedStuckLeads();

    // Exactly one lead advanced, and it landed in the rtp pipeline stage.
    const leadUpdates = dbOperations.filter(
      (o) => o.method === "update" && o.table === leadsTable,
    );
    expect(leadUpdates).toHaveLength(1);
    expect(leadUpdates[0]?.setArgs?.[0]).toMatchObject({ stage: "rtp" });

    // No ambiguous notification for a clean single match.
    expect(
      dbOperations.some(
        (o) =>
          o.method === "insert" &&
          o.table === notificationsTable &&
          (o.valuesArgs?.[0] as { type?: string } | undefined)?.type ===
            "lead_advance_ambiguous",
      ),
    ).toBe(false);
  });
});
