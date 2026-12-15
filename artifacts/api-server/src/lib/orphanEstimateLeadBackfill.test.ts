import { describe, it, expect, beforeEach, vi } from "vitest";

vi.mock("@workspace/db", async () => {
  const actual = await vi.importActual<typeof import("@workspace/db")>("@workspace/db");
  const { mockDb } = await import("../test/dbMock");
  return { ...actual, db: mockDb };
});

import { backfillLeadsForOrphanedEstimates } from "./orphanEstimateLeadBackfill";
import { recordLeadDeletionTombstone, hasLeadDeletionTombstone } from "./leadTombstones";
import { backfillInappSignedStuckLeads } from "./advanceSignedLead";
import { leadsTable, leadDeletionTombstonesTable } from "@workspace/db";
import { queueDbResults, resetDbQueue, dbOperations } from "../test/dbMock";

const COMPANY_ID = 7;
const CLIENT_ID = 258;

// An approved (non-draft, non-customer-request) estimate — exactly the shape
// that made deleted leads reappear: the backfill sees a quote with no lead.
function approvedEstimate(overrides: Record<string, unknown> = {}) {
  return {
    id: 4568,
    estimateNumber: "RCC 4568",
    companyId: COMPANY_ID,
    clientId: CLIENT_ID,
    status: "approved",
    notes: JSON.stringify({ _quoteData: true, scopeOfWork: "Driveway" }),
    title: "Hamid D Markazi",
    total: "12000",
    ...overrides,
  };
}

const clientRow = {
  id: CLIENT_ID,
  firstName: "Hamid",
  lastName: "Markazi",
  email: "hamid@example.com",
  phone: "555-0102",
  address: "1 Elm St",
  company: null,
};

function leadInserts() {
  return dbOperations.filter((o) => o.method === "insert" && o.table === leadsTable);
}

describe("backfillLeadsForOrphanedEstimates — deletion tombstones outrank the repair", () => {
  beforeEach(() => resetDbQueue());

  it("does NOT recreate a lead whose deletion is tombstoned, even with an approved quote", async () => {
    // DB sequence:
    //   1. select all estimates          → [approved estimate]
    //   2. select existing lead by rcc   → []   (the lead was deleted)
    //   3. select existing invoice       → []
    //   4. select client                 → [client]
    //   5. select tombstone              → [{id: 1}]  (deletion recorded)
    queueDbResults(
      [approvedEstimate()],
      [],
      [],
      [clientRow],
      [{ id: 1 }],
    );

    await backfillLeadsForOrphanedEstimates();

    expect(leadInserts()).toHaveLength(0);
  });

  it("still backfills a genuinely orphaned estimate (no tombstone)", async () => {
    //   1. select all estimates          → [approved estimate]
    //   2. select existing lead by rcc   → []
    //   3. select existing invoice       → []
    //   4. select client                 → [client]
    //   5. select tombstone              → []   (never deleted — lost to a bug)
    //   6. insert lead                   → []
    queueDbResults(
      [approvedEstimate()],
      [],
      [],
      [clientRow],
      [],
      [],
    );

    await backfillLeadsForOrphanedEstimates();

    expect(leadInserts()).toHaveLength(1);
    expect(leadInserts()[0]?.valuesArgs?.[0]).toMatchObject({
      companyId: COMPANY_ID,
      rccNumber: "RCC 4568",
      stage: "new",
      convertedToClientId: CLIENT_ID,
    });
  });

  it("skips drafts before ever touching the tombstone table", async () => {
    //   1. select all estimates → [draft estimate] — nothing else runs.
    queueDbResults([approvedEstimate({ status: "draft" })]);

    await backfillLeadsForOrphanedEstimates();

    expect(leadInserts()).toHaveLength(0);
    expect(dbOperations.filter((o) => o.method === "select")).toHaveLength(1);
  });
});

describe("recordLeadDeletionTombstone / hasLeadDeletionTombstone", () => {
  beforeEach(() => resetDbQueue());

  it("captures every match key the backfill could use to rebuild the lead", async () => {
    queueDbResults([]);
    await recordLeadDeletionTombstone({
      companyId: COMPANY_ID,
      rccNumber: "RCC 4568",
      convertedToClientId: CLIENT_ID,
      email: "hamid@example.com",
      phone: "555-0102",
      firstName: "Hamid",
      lastName: "Markazi",
    });

    const insert = dbOperations.find(
      (o) => o.method === "insert" && o.table === leadDeletionTombstonesTable,
    );
    expect(insert?.valuesArgs?.[0]).toMatchObject({
      companyId: COMPANY_ID,
      rccNumber: "RCC 4568",
      clientId: CLIENT_ID,
      email: "hamid@example.com",
      phone: "555-0102",
    });
  });

  it("returns false without querying when there are no usable match keys", async () => {
    const result = await hasLeadDeletionTombstone(COMPANY_ID, {
      rccNumber: "",
      clientId: null,
      email: "",
      phone: "12345", // too short to be a real phone key
    });
    expect(result).toBe(false);
    expect(dbOperations).toHaveLength(0);
  });
});

describe("signed-quote sweep never recreates a deleted lead", () => {
  beforeEach(() => resetDbQueue());

  it("backfillInappSignedStuckLeads only moves existing leads — a deleted (tombstoned) lead matches nothing and no lead row is inserted", async () => {
    // The signed estimate's lead was deleted, so every match tier comes back
    // empty. The sweep must end without inserting or updating any lead.
    //   1. select candidate estimates                 → [signed estimate]
    //   2. select client (email/phone tier)           → [client]
    //   3. findSignedLeadMatch tier-1 rcc select      → []
    //   4. tier-2 client-id select                    → []
    //   5. tier-3 email/phone select                  → []
    queueDbResults(
      [{
        id: 4568,
        estimateNumber: "RCC 4568",
        clientId: CLIENT_ID,
        companyId: COMPANY_ID,
        notes: JSON.stringify({ clientSignature: "data:image/png;base64,AAAA" }),
      }],
      [clientRow],
      [],
      [],
      [],
    );

    await backfillInappSignedStuckLeads();

    expect(leadInserts()).toHaveLength(0);
    expect(
      dbOperations.some((o) => o.method === "update" && o.table === leadsTable),
    ).toBe(false);
  });
});
