import { describe, it, expect, beforeEach, vi } from "vitest";
import express, { type Express, type Request, type Response, type NextFunction } from "express";
import request from "supertest";

// Capture the mocked Anthropic `messages.create` so each test can control the
// model response. vi.hoisted lets us reference it inside the (hoisted) mock
// factory below.
const { createMock } = vi.hoisted(() => ({ createMock: vi.fn() }));

vi.mock("@anthropic-ai/sdk", () => ({
  default: class {
    messages = { create: createMock };
  },
}));

// Avoid a real DB connection; the scan-receipt route never queries the DB when
// req.user is stubbed, but the router imports these symbols transitively.
vi.mock("@workspace/db", async () => {
  const actual = await vi.importActual<typeof import("@workspace/db")>("@workspace/db");
  return { ...actual, db: {} };
});

import aiRouter from "./ai";

function textResponse(obj: unknown) {
  return { content: [{ type: "text", text: JSON.stringify(obj) }] };
}

function buildApp(): Express {
  const app = express();
  app.use(express.json({ limit: "10mb" }));
  app.use((req: Request, _res: Response, next: NextFunction) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (req as any).user = { companyId: 42 };
    next();
  });
  app.use(aiRouter);
  return app;
}

const IMG = Buffer.from("fake-image-bytes").toString("base64");

describe("POST /ai/scan-receipt (suggestedName contract)", () => {
  let app: Express;

  beforeEach(() => {
    createMock.mockReset();
    app = buildApp();
  });

  it("returns 200 and preserves suggestedName from the model response", async () => {
    createMock.mockResolvedValue(
      textResponse({
        vendor: "Home Depot",
        total: 123.45,
        tax: 10.5,
        subtotal: 112.95,
        date: "2025-01-15",
        paymentMethod: "credit",
        suggestedCategory: "materials",
        suggestedName: "Home Depot Receipt 2025-01-15",
        lineItems: [],
        confidence: "high",
        notes: null,
      }),
    );

    const res = await request(app)
      .post("/ai/scan-receipt")
      .send({ image: IMG, mimeType: "image/jpeg" });

    expect(res.status).toBe(200);
    expect(res.body).toHaveProperty("suggestedName", "Home Depot Receipt 2025-01-15");
    expect(res.body.vendor).toBe("Home Depot");
  });

  it("returns 200 when suggestedName is null (vendor unreadable)", async () => {
    createMock.mockResolvedValue(
      textResponse({
        vendor: null,
        total: null,
        suggestedCategory: "materials",
        suggestedName: null,
        lineItems: [],
        confidence: "low",
        notes: null,
      }),
    );

    const res = await request(app)
      .post("/ai/scan-receipt")
      .send({ image: IMG, mimeType: "image/jpeg" });

    expect(res.status).toBe(200);
    expect(res.body).toHaveProperty("suggestedName", null);
  });

  it("coerces an absent suggestedName to null and fills the documented shape", async () => {
    createMock.mockResolvedValue(
      textResponse({
        vendor: "Lowe's",
        total: 55,
        suggestedCategory: "materials",
        lineItems: [],
        confidence: "high",
      }),
    );

    const res = await request(app)
      .post("/ai/scan-receipt")
      .send({ image: IMG, mimeType: "image/jpeg" });

    expect(res.status).toBe(200);
    expect(res.body.vendor).toBe("Lowe's");
    expect(res.body.suggestedName).toBeNull();
    expect(res.body.tax).toBeNull();
    expect(res.body.subtotal).toBeNull();
    expect(res.body.date).toBeNull();
  });

  it("coerces a malformed (non-string) suggestedName to null", async () => {
    createMock.mockResolvedValue(
      textResponse({
        vendor: "Menards",
        suggestedName: 12345,
        lineItems: [],
        confidence: "low",
      }),
    );

    const res = await request(app)
      .post("/ai/scan-receipt")
      .send({ image: IMG, mimeType: "image/jpeg" });

    expect(res.status).toBe(200);
    expect(res.body.suggestedName).toBeNull();
  });

  it("coerces a garbage model response into a well-typed, safe payload", async () => {
    createMock.mockResolvedValue(
      textResponse({
        vendor: 42,
        total: "not a number",
        tax: NaN,
        subtotal: "$1,250.75",
        date: "January 5th",
        paymentMethod: 999,
        suggestedCategory: "food",
        suggestedName: "   ",
        lineItems: "nope",
        confidence: "sky-high",
        notes: 12,
      }),
    );

    const res = await request(app)
      .post("/ai/scan-receipt")
      .send({ image: IMG, mimeType: "image/jpeg" });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      vendor: null,
      total: null,
      tax: null,
      subtotal: 1250.75,
      date: null,
      paymentMethod: null,
      suggestedCategory: null,
      suggestedName: null,
      lineItems: [],
      confidence: "low",
      notes: null,
    });
  });

  it("normalizes line items and drops entries with no description", async () => {
    createMock.mockResolvedValue(
      textResponse({
        vendor: "Home Depot",
        total: 20,
        suggestedCategory: "MATERIALS",
        date: "2025-02-01",
        lineItems: [
          { description: "  Rebar  ", quantity: "3", price: "$4.50" },
          { description: "", quantity: 1, price: 10 },
          { description: "Cement", quantity: "bad", price: "bad" },
        ],
        confidence: "HIGH",
      }),
    );

    const res = await request(app)
      .post("/ai/scan-receipt")
      .send({ image: IMG, mimeType: "image/jpeg" });

    expect(res.status).toBe(200);
    expect(res.body.suggestedCategory).toBe("materials");
    expect(res.body.confidence).toBe("high");
    expect(res.body.lineItems).toEqual([
      { description: "Rebar", quantity: 3, price: 4.5 },
      { description: "Cement", quantity: 1, price: 0 },
    ]);
  });

  it("returns 500 when the model returns no parseable JSON (scan failure)", async () => {
    createMock.mockResolvedValue({ content: [{ type: "text", text: "I could not read this." }] });

    const res = await request(app)
      .post("/ai/scan-receipt")
      .send({ image: IMG, mimeType: "image/jpeg" });

    expect(res.status).toBe(500);
    expect(res.body).toHaveProperty("error");
  });

  it("returns 500 when the model call throws (scan failure)", async () => {
    createMock.mockRejectedValue(new Error("model unavailable"));

    const res = await request(app)
      .post("/ai/scan-receipt")
      .send({ image: IMG, mimeType: "image/jpeg" });

    expect(res.status).toBe(500);
    expect(res.body).toHaveProperty("error");
  });

  it("returns 400 when no image is supplied", async () => {
    const res = await request(app).post("/ai/scan-receipt").send({});
    expect(res.status).toBe(400);
    expect(createMock).not.toHaveBeenCalled();
  });
});

describe("POST /ai/estimate-stairs (safe pricing contract)", () => {
  let app: Express;

  const goodInputs = {
    stepType: "monolithic",
    numSteps: 5,
    lengthFt: 4,
    widthFt: 4,
    heightIn: 35,
    topPadSqFt: 16,
  };

  beforeEach(() => {
    createMock.mockReset();
    app = buildApp();
  });

  it("returns 200 and preserves a well-formed estimate", async () => {
    createMock.mockResolvedValue(
      textResponse({
        concreteYards: 1.5,
        laborHours: 16,
        crewDays: 2,
        materials: [{ label: "Concrete (1.5 yd³)", cost: 500 }],
        materialTotal: 500,
        laborCost: 1120,
        overhead: 1500,
        subtotal: 3120,
        markup: 780,
        total: 3900,
        description: "5-step monolithic concrete stairs, 4ft wide",
        assumptions: ["Assumed 4in gravel base"],
      }),
    );

    const res = await request(app).post("/ai/estimate-stairs").send(goodInputs);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      concreteYards: 1.5,
      laborHours: 16,
      crewDays: 2,
      materials: [{ label: "Concrete (1.5 yd³)", cost: 500 }],
      materialTotal: 500,
      laborCost: 1120,
      overhead: 1500,
      subtotal: 3120,
      markup: 780,
      total: 3900,
      description: "5-step monolithic concrete stairs, 4ft wide",
      assumptions: ["Assumed 4in gravel base"],
    });
  });

  it("coerces a garbage model response into a well-typed, safe payload", async () => {
    createMock.mockResolvedValue(
      textResponse({
        concreteYards: "not a number",
        laborHours: NaN,
        crewDays: null,
        materials: "nope",
        materialTotal: "$1,250.75",
        laborCost: undefined,
        overhead: Infinity,
        subtotal: "abc",
        markup: {},
        total: "3,900",
        description: 12345,
        assumptions: "not an array",
      }),
    );

    const res = await request(app).post("/ai/estimate-stairs").send(goodInputs);

    // With no usable base quantities (materials array garbage, laborHours
    // NaN) every derived figure collapses to 0 — the model's claimed
    // materialTotal/total are ignored, never passed through.
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      concreteYards: 0,
      laborHours: 0,
      crewDays: 0,
      materials: [],
      materialTotal: 0,
      laborCost: 0,
      overhead: 0,
      subtotal: 0,
      markup: 0,
      total: 0,
      description: "",
      assumptions: [],
    });
  });

  it("re-derives subtotal/markup/total when the model's numbers don't add up", async () => {
    createMock.mockResolvedValue(
      textResponse({
        concreteYards: 1.5,
        laborHours: 16,
        crewDays: 99, // wrong — should be ceil(16/8) = 2
        materials: [{ label: "Concrete", cost: 500 }],
        materialTotal: 9999, // wrong — should be 500
        laborCost: 1, // wrong — should be 16 × 70 = 1120
        overhead: 0, // wrong — should be 750 × 2 = 1500
        subtotal: 12345, // wrong — should be 3120
        markup: 1, // wrong — should be 780
        total: 999999, // wrong — should be 3900
        description: "5-step stairs",
        assumptions: [],
      }),
    );

    const res = await request(app).post("/ai/estimate-stairs").send(goodInputs);

    expect(res.status).toBe(200);
    expect(res.body.crewDays).toBe(2);
    expect(res.body.materialTotal).toBe(500);
    expect(res.body.laborCost).toBe(1120);
    expect(res.body.overhead).toBe(1500);
    expect(res.body.subtotal).toBe(3120);
    expect(res.body.markup).toBe(780);
    expect(res.body.total).toBe(3900);
    // Internal consistency invariants
    expect(res.body.subtotal).toBe(res.body.materialTotal + res.body.laborCost + res.body.overhead);
    expect(res.body.markup).toBeCloseTo(res.body.subtotal * 0.25, 2);
    expect(res.body.total % 25).toBe(0);
  });

  it("clamps negative model numbers to zero (never a negative price)", async () => {
    createMock.mockResolvedValue(
      textResponse({
        concreteYards: -2,
        laborHours: -40,
        materials: [{ label: "Concrete", cost: -500 }],
        total: -1000,
        description: "bad",
        assumptions: [],
      }),
    );

    const res = await request(app).post("/ai/estimate-stairs").send(goodInputs);

    expect(res.status).toBe(200);
    expect(res.body.concreteYards).toBe(0);
    expect(res.body.laborHours).toBe(0);
    expect(res.body.materials).toEqual([{ label: "Concrete", cost: 0 }]);
    for (const key of ["materialTotal", "laborCost", "overhead", "subtotal", "markup", "total"]) {
      expect(res.body[key]).toBeGreaterThanOrEqual(0);
    }
  });

  it("applies the $750/crew-day overhead with a 1-day minimum for small jobs", async () => {
    createMock.mockResolvedValue(
      textResponse({
        laborHours: 3, // under one 8-hour day
        crewDays: 0, // wrong — min 1 when there is work
        materials: [{ label: "Concrete (short load)", cost: 500 }],
        description: "small stoop",
        assumptions: [],
      }),
    );

    const res = await request(app).post("/ai/estimate-stairs").send(goodInputs);

    expect(res.status).toBe(200);
    expect(res.body.crewDays).toBe(1);
    expect(res.body.overhead).toBe(750);
    expect(res.body.laborCost).toBe(210); // 3 × $70
    expect(res.body.subtotal).toBe(1460);
    expect(res.body.markup).toBe(365);
    expect(res.body.total).toBe(1825); // 1825 is already a multiple of 25
  });

  it("normalizes materials and drops entries with no label", async () => {
    createMock.mockResolvedValue(
      textResponse({
        total: 100,
        materials: [
          { label: "  Rebar  ", cost: "$4.50" },
          { label: "", cost: 10 },
          { label: "Gravel", cost: "bad" },
          "junk",
        ],
        assumptions: ["  keep me  ", "", 42, "  another  "],
      }),
    );

    const res = await request(app).post("/ai/estimate-stairs").send(goodInputs);

    expect(res.status).toBe(200);
    expect(res.body.materials).toEqual([
      { label: "Rebar", cost: 4.5 },
      { label: "Gravel", cost: 0 },
    ]);
    expect(res.body.assumptions).toEqual(["keep me", "another"]);
  });

  it("returns 500 when the model returns no parseable JSON", async () => {
    createMock.mockResolvedValue({ content: [{ type: "text", text: "I cannot estimate this." }] });

    const res = await request(app).post("/ai/estimate-stairs").send(goodInputs);

    expect(res.status).toBe(500);
    expect(res.body).toHaveProperty("error");
  });

  it("returns 400 when numSteps is missing", async () => {
    const res = await request(app).post("/ai/estimate-stairs").send({ stepType: "monolithic" });
    expect(res.status).toBe(400);
    expect(createMock).not.toHaveBeenCalled();
  });
});

describe("POST /ai/estimate-block-wall (structured quantities contract)", () => {
  let app: Express;

  beforeEach(() => {
    createMock.mockReset();
    app = buildApp();
  });

  it("returns 200 and preserves well-formed whole-number quantities", async () => {
    createMock.mockResolvedValue(
      textResponse({
        mortarBags: 14,
        days: 3,
        crewSize: 4,
        assumptions: ["~7 SF per bag for modular brick"],
      }),
    );

    const res = await request(app)
      .post("/ai/estimate-block-wall")
      .send({ sqft: 400, materialType: "brick" });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      mortarBags: 14,
      days: 3,
      crewSize: 4,
      assumptions: ["~7 SF per bag for modular brick"],
    });
  });

  it("rounds fractional bag/day counts up to whole units", async () => {
    createMock.mockResolvedValue(
      textResponse({ mortarBags: 13.2, days: 2.1, crewSize: 3.6, assumptions: [] }),
    );

    const res = await request(app)
      .post("/ai/estimate-block-wall")
      .send({ sqft: 400, materialType: "block" });

    expect(res.status).toBe(200);
    expect(res.body.mortarBags).toBe(14);
    expect(res.body.days).toBe(3);
    expect(res.body.crewSize).toBe(4);
  });

  it("falls back to deterministic heuristics when the model returns garbage", async () => {
    createMock.mockResolvedValue(
      textResponse({ mortarBags: "lots", days: -2, crewSize: null, assumptions: "nope" }),
    );

    const res = await request(app)
      .post("/ai/estimate-block-wall")
      .send({ sqft: 400, materialType: "brick" });

    expect(res.status).toBe(200);
    // brick fallback: ceil(400/7) = 58 bags; ceil(400/200) = 2 days; crew 3.
    expect(res.body).toEqual({ mortarBags: 58, days: 2, crewSize: 3, assumptions: [] });
  });

  it("degrades to fallback quantities when the model returns no parseable JSON", async () => {
    createMock.mockResolvedValue({ content: [{ type: "text", text: "I cannot estimate this." }] });

    const res = await request(app)
      .post("/ai/estimate-block-wall")
      .send({ sqft: 250, materialType: "block" });

    expect(res.status).toBe(200);
    // block fallback: ceil(250/12.5) = 20 bags; ceil(250/200) = 2 days.
    expect(res.body).toEqual({ mortarBags: 20, days: 2, crewSize: 3, assumptions: [] });
  });

  it("treats an unknown material type as block", async () => {
    createMock.mockResolvedValue({ content: [{ type: "text", text: "garbage" }] });

    const res = await request(app)
      .post("/ai/estimate-block-wall")
      .send({ sqft: 100, materialType: "marble" });

    expect(res.status).toBe(200);
    expect(res.body.mortarBags).toBe(Math.ceil(100 / 12.5)); // 8
    expect(res.body.days).toBe(1);
  });

  it("returns 500 when the model call throws", async () => {
    createMock.mockRejectedValue(new Error("model unavailable"));

    const res = await request(app)
      .post("/ai/estimate-block-wall")
      .send({ sqft: 400, materialType: "stone" });

    expect(res.status).toBe(500);
    expect(res.body).toHaveProperty("error");
  });

  it("returns 400 when sqft is missing or non-positive", async () => {
    for (const body of [{}, { sqft: 0 }, { sqft: -10 }, { sqft: "abc" }]) {
      const res = await request(app).post("/ai/estimate-block-wall").send(body);
      expect(res.status).toBe(400);
    }
    expect(createMock).not.toHaveBeenCalled();
  });
});

describe("POST /ai/suggest-scope (safe suggestion contract)", () => {
  let app: Express;

  const goodInputs = {
    description: "Pour a new driveway",
    projectType: "Concrete",
    clientName: "Jane Doe",
  };

  beforeEach(() => {
    createMock.mockReset();
    app = buildApp();
  });

  it("returns 200 and trims a well-formed suggestion", async () => {
    createMock.mockResolvedValue({
      content: [{ type: "text", text: "  Demolish and remove the existing driveway, then form and pour a new 4in reinforced concrete slab.  " }],
    });

    const res = await request(app).post("/ai/suggest-scope").send(goodInputs);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      suggestion: "Demolish and remove the existing driveway, then form and pour a new 4in reinforced concrete slab.",
    });
  });

  it("returns a safe empty suggestion when the model returns no text block", async () => {
    createMock.mockResolvedValue({ content: [] });

    const res = await request(app).post("/ai/suggest-scope").send(goodInputs);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ suggestion: "" });
  });

  it("coerces a non-string / whitespace-only model response to an empty suggestion", async () => {
    createMock.mockResolvedValue({ content: [{ type: "text", text: "   " }] });

    const res = await request(app).post("/ai/suggest-scope").send(goodInputs);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ suggestion: "" });
  });

  it("returns 400 when description is missing", async () => {
    const res = await request(app).post("/ai/suggest-scope").send({ projectType: "Concrete" });
    expect(res.status).toBe(400);
    expect(createMock).not.toHaveBeenCalled();
  });
});
