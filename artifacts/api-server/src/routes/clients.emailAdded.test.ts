// Route-level wiring tests for PUT /clients/:id's "email was just added"
// transition. The catch-up helpers themselves (handleClientEmailAdded,
// handleClientEmailAddedForInvoices) have their own unit tests — here they
// are mocked outright so these tests pin down the ROUTE's contract:
//
//   1. Saving an email onto a client that had none invokes BOTH the
//      job-reminder catch-up and the payment-reminder catch-up.
//   2. Neither helper runs when the client already had an email, or when
//      the saved email is still blank.
//   3. Both helpers are best-effort: a failure in either one never fails
//      the client update response, and a failure in the first never
//      prevents the second from running.
import { describe, it, expect, beforeEach, vi } from "vitest";
import express, { type Express, type Request, type Response, type NextFunction } from "express";
import request from "supertest";

vi.mock("@workspace/db", async () => {
  const actual = await vi.importActual<typeof import("@workspace/db")>("@workspace/db");
  const { mockDb } = await import("../test/dbMock");
  return { ...actual, db: mockDb };
});

// Replace the catch-up helpers with spies so the tests assert the route's
// wiring (when they're called, with what, and how failures are handled)
// rather than re-testing the helpers' internals.
vi.mock("./reminders", () => ({
  handleClientEmailAdded: vi.fn(async () => ({ sent: 0, failed: 0 })),
}));
vi.mock("../lib/unpaidInvoiceAlerts", () => ({
  handleClientEmailAddedForInvoices: vi.fn(async () => ({ sent: 0, failed: 0 })),
}));

import clientsRouter from "./clients";
import { handleClientEmailAdded } from "./reminders";
import { handleClientEmailAddedForInvoices } from "../lib/unpaidInvoiceAlerts";
import { queueDbResults, resetDbQueue } from "../test/dbMock";

function buildApp(): Express {
  const app = express();
  app.use(express.json());
  app.use((req: Request, _res: Response, next: NextFunction) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (req as any).user = { companyId: 42 };
    next();
  });
  app.use(clientsRouter);
  return app;
}

const updatedRow = {
  id: 11,
  firstName: "Sam",
  lastName: "Rivera",
  company: null,
  email: "added@example.com",
  phone: "555-1212",
  address: null, city: null, state: null, zip: null, notes: null,
  status: "active",
  portalToken: "tok",
  companyId: 42,
  createdAt: new Date(),
  updatedAt: new Date(),
  deletedAt: null,
};

describe("PUT /clients/:id (email-added catch-up helper wiring)", () => {
  let app: Express;

  beforeEach(() => {
    resetDbQueue();
    vi.mocked(handleClientEmailAdded).mockReset().mockResolvedValue({ sent: 0, failed: 0 });
    vi.mocked(handleClientEmailAddedForInvoices).mockReset().mockResolvedValue({ sent: 0, failed: 0 });
    app = buildApp();
  });

  it("saving an email onto a client that had none triggers BOTH catch-up helpers", async () => {
    queueDbResults([{ email: null }]); // SELECT prior email → none
    queueDbResults([updatedRow]); // UPDATE clients .returning()

    const res = await request(app)
      .put("/clients/11")
      .send({ firstName: "Sam", lastName: "Rivera", email: "added@example.com" });

    expect(res.status).toBe(200);
    expect(res.body.email).toBe("added@example.com");

    expect(handleClientEmailAdded).toHaveBeenCalledTimes(1);
    expect(handleClientEmailAdded).toHaveBeenCalledWith({
      id: 11,
      companyId: 42,
      email: "added@example.com",
      firstName: "Sam",
      lastName: "Rivera",
    });
    expect(handleClientEmailAddedForInvoices).toHaveBeenCalledTimes(1);
    expect(handleClientEmailAddedForInvoices).toHaveBeenCalledWith({
      id: 11,
      companyId: 42,
      email: "added@example.com",
      firstName: "Sam",
    });
  });

  it("treats a whitespace-only prior email as 'no email' (still an add)", async () => {
    queueDbResults([{ email: "   " }]); // SELECT prior email → blank after trim
    queueDbResults([updatedRow]); // UPDATE clients .returning()

    const res = await request(app)
      .put("/clients/11")
      .send({ firstName: "Sam", lastName: "Rivera", email: "added@example.com" });

    expect(res.status).toBe(200);
    expect(handleClientEmailAdded).toHaveBeenCalledTimes(1);
    expect(handleClientEmailAddedForInvoices).toHaveBeenCalledTimes(1);
  });

  it("does NOT run either helper when the client already had an email", async () => {
    queueDbResults([{ email: "old@example.com" }]); // SELECT prior email → present
    queueDbResults([updatedRow]); // UPDATE clients .returning()

    const res = await request(app)
      .put("/clients/11")
      .send({ firstName: "Sam", lastName: "Rivera", email: "added@example.com" });

    expect(res.status).toBe(200);
    expect(handleClientEmailAdded).not.toHaveBeenCalled();
    expect(handleClientEmailAddedForInvoices).not.toHaveBeenCalled();
  });

  it("does NOT run either helper when the saved email is still blank", async () => {
    queueDbResults([{ email: null }]); // SELECT prior email → none
    queueDbResults([{ ...updatedRow, email: null }]); // UPDATE clients .returning()

    const res = await request(app)
      .put("/clients/11")
      .send({ firstName: "Sam", lastName: "Rivera" });

    expect(res.status).toBe(200);
    expect(handleClientEmailAdded).not.toHaveBeenCalled();
    expect(handleClientEmailAddedForInvoices).not.toHaveBeenCalled();
  });

  it("a job-reminder helper failure never fails the response and still runs the invoice helper", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    queueDbResults([{ email: null }]); // SELECT prior email → none
    queueDbResults([updatedRow]); // UPDATE clients .returning()
    vi.mocked(handleClientEmailAdded).mockRejectedValueOnce(new Error("job catch-up down"));

    const res = await request(app)
      .put("/clients/11")
      .send({ firstName: "Sam", lastName: "Rivera", email: "added@example.com" });

    expect(res.status).toBe(200);
    expect(res.body.id).toBe(11);
    // The first helper blowing up must not short-circuit the second.
    expect(handleClientEmailAddedForInvoices).toHaveBeenCalledTimes(1);
    errSpy.mockRestore();
  });

  it("a payment-reminder helper failure never fails the response", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    queueDbResults([{ email: null }]); // SELECT prior email → none
    queueDbResults([updatedRow]); // UPDATE clients .returning()
    vi.mocked(handleClientEmailAddedForInvoices).mockRejectedValueOnce(
      new Error("invoice catch-up down"),
    );

    const res = await request(app)
      .put("/clients/11")
      .send({ firstName: "Sam", lastName: "Rivera", email: "added@example.com" });

    expect(res.status).toBe(200);
    expect(res.body.id).toBe(11);
    expect(handleClientEmailAdded).toHaveBeenCalledTimes(1);
    errSpy.mockRestore();
  });
});
