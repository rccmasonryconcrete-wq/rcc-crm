import { describe, it, expect, beforeEach, vi } from "vitest";

vi.mock("@workspace/db", async () => {
  const actual = await vi.importActual<typeof import("@workspace/db")>("@workspace/db");
  const { mockDb } = await import("../test/dbMock");
  return { ...actual, db: mockDb };
});

import { syncQuotePricingForEstimate } from "./syncQuotePricing";
import { leadsTable, jobsTable } from "@workspace/db";
import { queueDbResults, resetDbQueue, dbOperations } from "../test/dbMock";

// The company's sub payout percent is looked up with an extra DB read; stub it
// so the queued fake DB results in this file stay in order.
vi.mock("./payout", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./payout")>()),
  getCompanySubPayoutPercent: async () => 61,
}));


describe("syncQuotePricingForEstimate", () => {
  beforeEach(() => {
    resetDbQueue();
  });

  it("reprices matching leads and their live jobs from the quote total", async () => {
    queueDbResults(
      // precise-rcc lead select
      [{ id: 7, convertedToClientId: 88 }],
      // leads update
      [],
      // jobs update .returning
      [{ id: 41 }],
    );

    const result = await syncQuotePricingForEstimate({
      companyId: 42,
      estimateNumber: "4595",
      total: "9230.00",
    });

    expect(result).toEqual({ leadsUpdated: 1, jobsUpdated: 1, payoutsUpdated: 0 });
    const leadUpdate = dbOperations.find((o) => o.method === "update" && o.table === leadsTable);
    expect(leadUpdate?.setArgs?.[0]).toMatchObject({ estimatedValue: "9230" });
    const jobUpdate = dbOperations.find((o) => o.method === "update" && o.table === jobsTable);
    expect(jobUpdate?.setArgs?.[0]).toMatchObject({ totalValue: "9230" });
  });

  it("does nothing when no lead matches the estimate number", async () => {
    queueDbResults(
      [], // precise-rcc lead select → no match
    );

    const result = await syncQuotePricingForEstimate({
      companyId: 42,
      estimateNumber: "9999",
      total: "500",
    });

    expect(result).toEqual({ leadsUpdated: 0, jobsUpdated: 0, payoutsUpdated: 0 });
    expect(dbOperations.some((o) => o.method === "update")).toBe(false);
  });

  it("skips estimates without a number or a usable total", async () => {
    expect(await syncQuotePricingForEstimate({ companyId: 42, estimateNumber: null, total: "100" }))
      .toEqual({ leadsUpdated: 0, jobsUpdated: 0, payoutsUpdated: 0 });
    expect(await syncQuotePricingForEstimate({ companyId: 42, estimateNumber: "4595", total: null }))
      .toEqual({ leadsUpdated: 0, jobsUpdated: 0, payoutsUpdated: 0 });
    expect(dbOperations.length).toBe(0);
  });

  it("skips the job update when matched leads have no client yet", async () => {
    queueDbResults(
      [{ id: 7, convertedToClientId: null }], // lead not converted
      [], // leads update
    );

    const result = await syncQuotePricingForEstimate({
      companyId: 42,
      estimateNumber: "4595",
      total: 1200,
    });

    expect(result).toEqual({ leadsUpdated: 1, jobsUpdated: 0, payoutsUpdated: 0 });
    expect(dbOperations.some((o) => o.method === "update" && o.table === jobsTable)).toBe(false);
  });

  it("re-syncs a stored payout to 61% when the quote total changed", async () => {
    queueDbResults(
      // lead had old price 8000 and a stored payout for it
      [{ id: 7, convertedToClientId: null, estimatedValue: "8000", payout: "4880" }],
      // leads price update
      [],
      // payout update
      [],
    );

    const result = await syncQuotePricingForEstimate({
      companyId: 42,
      estimateNumber: "4595",
      total: "9230.00",
    });

    expect(result.payoutsUpdated).toBe(1);
    const updates = dbOperations.filter((o) => o.method === "update" && o.table === leadsTable);
    // second leads update carries the new payout = 9230 * 0.61
    expect(updates[1]?.setArgs?.[0]).toMatchObject({ payout: "5630.3" });
  });

  it("leaves a custom stored payout alone when the price didn't change", async () => {
    queueDbResults(
      // price already matches the quote total; payout is a custom amount
      [{ id: 7, convertedToClientId: null, estimatedValue: "9230", payout: "5000" }],
      // leads price update (refresh, same value)
      [],
    );

    const result = await syncQuotePricingForEstimate({
      companyId: 42,
      estimateNumber: "4595",
      total: "9230",
    });

    expect(result.payoutsUpdated).toBe(0);
    const updates = dbOperations.filter((o) => o.method === "update" && o.table === leadsTable);
    expect(updates.length).toBe(1);
  });

  it("repairStalePayouts forces drifted payouts back to 61% even without a price change", async () => {
    const { db } = await import("@workspace/db");
    queueDbResults(
      [{ id: 7, convertedToClientId: null, estimatedValue: "9230", payout: "4880" }],
      [], // leads price update
      [], // payout repair update
    );

    const result = await syncQuotePricingForEstimate(
      { companyId: 42, estimateNumber: "4595", total: "9230" },
      db,
      { repairStalePayouts: true },
    );

    expect(result.payoutsUpdated).toBe(1);
    const updates = dbOperations.filter((o) => o.method === "update" && o.table === leadsTable);
    expect(updates[1]?.setArgs?.[0]).toMatchObject({ payout: "5630.3" });
  });

  it("never touches leads with no stored payout (NULL follows the price automatically)", async () => {
    queueDbResults(
      [{ id: 7, convertedToClientId: null, estimatedValue: "8000", payout: null }],
      [], // leads price update
    );

    const result = await syncQuotePricingForEstimate({
      companyId: 42,
      estimateNumber: "4595",
      total: "9230",
    });

    expect(result.payoutsUpdated).toBe(0);
    const updates = dbOperations.filter((o) => o.method === "update" && o.table === leadsTable);
    expect(updates.length).toBe(1);
  });
});
