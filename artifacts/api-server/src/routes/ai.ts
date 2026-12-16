import { getCompanyPricing } from "./company-pricing";
import { requireAiCredit } from "../lib/aiQuota";
import { Router, type IRouter, type Request, type Response, type NextFunction } from "express";
import Anthropic from "@anthropic-ai/sdk";
import { db, workersTable } from "@workspace/db";
import { eq } from "drizzle-orm";
import { findDuplicateExpenseCandidates } from "../lib/dedup";

const router: IRouter = Router();

const anthropic = new Anthropic({
  baseURL: process.env.AI_INTEGRATIONS_ANTHROPIC_BASE_URL || undefined,
  apiKey: process.env.AI_INTEGRATIONS_ANTHROPIC_API_KEY || process.env.ANTHROPIC_API_KEY,
});

// AI scope/receipt helpers must be reachable for both admins and the
// foreman / project_manager roles that share the admin portal. Per
// product decision (2026-05-16) they are NOT admin-only.
//
// We resolve auth in this router directly instead of relying on the
// shared `requireAuth` chain so:
//   * an admin session (req.user set by authMiddleware) works;
//   * a PM/foreman worker bearer (req.user set by authMiddleware) works;
//   * a worker bearer sent through any other transport (e.g. a tab where
//     the global fetch wrapper didn't attach the header) still works as
//     long as the worker row is active and has an admin-capable role.
// On failure we always return 401 "Sign in required" — never the
// "Admin access required" 403 string, which has been confusing users
// into thinking AI features are admin-only when they are not.
const AI_ALLOWED_WORKER_ROLES = new Set(["project_manager", "foreman"]);

// Build the actual middleware. `allowedWorkerRoles = null` means any active
// worker is allowed (used by /ai/scan-receipt so members can scan receipts
// from the worker dashboard, matching the admin's Import Document feature).
//
// Precedence is intentional:
//   1. `req.user` set by the shared authMiddleware → admin session, always
//      allowed. The shared middleware does NOT process worker bearer
//      tokens, so seeing `req.user` here is a reliable admin signal.
//   2. Otherwise, look up the Authorization bearer ourselves as a worker
//      token, and gate on role if the route is role-restricted.
function makeAiAuth(allowedWorkerRoles: Set<string> | null) {
  return async function aiAuth(req: Request, res: Response, next: NextFunction) {
    if (req.user) {
      res.locals.aiCompanyId = req.user.companyId ?? null;
      next();
      return;
    }

    const h = req.headers["authorization"];
    const token = typeof h === "string" && h.startsWith("Bearer ") ? h.slice(7).trim() : "";
    if (token) {
      try {
        const [worker] = await db
          .select()
          .from(workersTable)
          .where(eq(workersTable.token, token))
          .limit(1);
        if (
          worker
          && (!worker.status || worker.status === "active")
          && (allowedWorkerRoles === null || allowedWorkerRoles.has(worker.role))
        ) {
          res.locals.aiCompanyId = worker.companyId;
          next();
          return;
        }
      } catch {
        // fall through to 401
      }
    }

    res.status(401).json({ error: "Sign in required to use AI features." });
  };
}

const requireAiAuthAnyWorker = makeAiAuth(null);
const requireAiAuthPmForeman = makeAiAuth(AI_ALLOWED_WORKER_ROLES);

const RECEIPT_SCAN_PROMPT = `You are an expert receipt scanner for a masonry and concrete contracting company. Analyze this receipt (an image or a PDF document) and extract the following information as accurately as possible.

IMPORTANT GUIDELINES:
- For vendor/store name: Look for the business name at the top of the receipt. Common construction suppliers include Home Depot, Lowe's, Menards, Ace Hardware, Quikrete, concrete suppliers, lumber yards, equipment rental companies, etc.
- For amounts: Extract the TOTAL amount paid (after tax). Also extract tax amount separately if visible.
- For date: Look for the transaction date, not printing date. Format as YYYY-MM-DD.
- For line items: Extract individual items purchased with their prices if visible.
- For payment method: Credit, debit, cash, check, etc.
- For deduction category: Suggest ONE of these categories based on what was purchased:
  - "materials" — concrete, cement, rebar, lumber, bricks, blocks, sand, gravel, asphalt, sealant, tools, equipment, supplies
  - "labor" — labor-related charges, subcontractor invoices, temp worker agencies
  - "overhead" — fuel, vehicle maintenance, office supplies, phone bills, insurance, rent, utilities, permits, fees
- For suggestedName: Suggest a short, clear, human-readable document name based on what the receipt shows. Prefer the format "<Vendor> Receipt <YYYY-MM-DD>" (e.g. "Home Depot Receipt 2025-01-15"). If the date is unknown, use just "<Vendor> Receipt". If the vendor cannot be read at all, set this to null. Do not include a file extension.

If any field is unclear or not visible, set it to null. For blurry or partial text, make your best guess and set "confidence" to "low" for that field.

Respond with ONLY valid JSON in this exact format:
{
  "vendor": "Store Name",
  "total": 123.45,
  "tax": 10.50,
  "subtotal": 112.95,
  "date": "2025-01-15",
  "paymentMethod": "credit",
  "suggestedCategory": "materials",
  "suggestedName": "Home Depot Receipt 2025-01-15",
  "lineItems": [
    { "description": "Item name", "quantity": 1, "price": 50.00 }
  ],
  "confidence": "high",
  "notes": "Any additional observations about the receipt"
}`;

// The documented shape the receipt-import UI consumes (see
// `ReceiptScanResult` in artifacts/masonry-crm/src/pages/dashboard.tsx).
interface ReceiptScanResult {
  vendor: string | null;
  total: number | null;
  tax: number | null;
  subtotal: number | null;
  date: string | null;
  paymentMethod: string | null;
  suggestedCategory: string | null;
  suggestedName: string | null;
  lineItems: { description: string; quantity: number; price: number }[];
  confidence: string;
  notes: string | null;
}

const RECEIPT_CATEGORIES = new Set(["materials", "labor", "overhead"]);
const CONFIDENCE_LEVELS = new Set(["high", "medium", "low"]);

function toFiniteNumberOrNull(v: unknown): number | null {
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v === "string") {
    const trimmed = v.trim().replace(/[$,]/g, "");
    if (!trimmed) return null;
    const n = Number(trimmed);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function toTrimmedStringOrNull(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const trimmed = v.trim();
  return trimmed ? trimmed : null;
}

// Dates must be YYYY-MM-DD so the review form's date input accepts them;
// anything else is dropped to null (the client then defaults to today).
function toDateStringOrNull(v: unknown): string | null {
  const s = toTrimmedStringOrNull(v);
  if (!s) return null;
  return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : null;
}

function normalizeLineItems(v: unknown): ReceiptScanResult["lineItems"] {
  if (!Array.isArray(v)) return [];
  return v
    .map((item) => {
      const row = (item && typeof item === "object" ? item : {}) as Record<string, unknown>;
      const description = toTrimmedStringOrNull(row.description) ?? "";
      const quantity = toFiniteNumberOrNull(row.quantity) ?? 1;
      const price = toFiniteNumberOrNull(row.price) ?? 0;
      return { description, quantity, price };
    })
    .filter((li) => li.description !== "");
}

// Coerce whatever the model produced into the documented ReceiptScanResult
// shape. Numbers become finite numbers or null, strings become trimmed
// strings or null, category/confidence are constrained to allowed values,
// and lineItems is always a well-formed array — so a malformed model
// response can never push NaN amounts or wrong-typed fields into the UI.
function normalizeReceiptScan(parsed: unknown): ReceiptScanResult {
  const row = (parsed && typeof parsed === "object" ? parsed : {}) as Record<string, unknown>;
  const catRaw = typeof row.suggestedCategory === "string"
    ? row.suggestedCategory.trim().toLowerCase()
    : "";
  const confRaw = typeof row.confidence === "string"
    ? row.confidence.trim().toLowerCase()
    : "";
  return {
    vendor: toTrimmedStringOrNull(row.vendor),
    total: toFiniteNumberOrNull(row.total),
    tax: toFiniteNumberOrNull(row.tax),
    subtotal: toFiniteNumberOrNull(row.subtotal),
    date: toDateStringOrNull(row.date),
    paymentMethod: toTrimmedStringOrNull(row.paymentMethod),
    suggestedCategory: RECEIPT_CATEGORIES.has(catRaw) ? catRaw : null,
    suggestedName: toTrimmedStringOrNull(row.suggestedName),
    lineItems: normalizeLineItems(row.lineItems),
    confidence: CONFIDENCE_LEVELS.has(confRaw) ? confRaw : "low",
    notes: toTrimmedStringOrNull(row.notes),
  };
}

router.post("/ai/scan-receipt", requireAiAuthAnyWorker, async (req, res) => {
  if (!(await requireAiCredit(res.locals.aiCompanyId as number | null | undefined, res))) return;
  try {
    const { image, mimeType } = req.body;
    if (!image || typeof image !== "string") {
      return void res.status(400).json({ error: "base64-encoded image is required" });
    }

    const mediaType = (mimeType || "image/jpeg") as
      | "image/jpeg"
      | "image/png"
      | "image/gif"
      | "image/webp"
      | "application/pdf";
    const validImageTypes = ["image/jpeg", "image/png", "image/gif", "image/webp"];
    const isPdf = mediaType === "application/pdf";
    if (!isPdf && !validImageTypes.includes(mediaType)) {
      return void res.status(400).json({ error: "Only image files (jpeg, png, gif, webp) or PDFs are supported for receipt scanning" });
    }

    const contentBlock: Anthropic.ContentBlockParam = isPdf
      ? {
          type: "document",
          source: { type: "base64", media_type: "application/pdf", data: image },
        }
      : {
          type: "image",
          source: {
            type: "base64",
            media_type: mediaType as "image/jpeg" | "image/png" | "image/gif" | "image/webp",
            data: image,
          },
        };

    const message = await anthropic.messages.create({
      model: "claude-sonnet-4-5",
      max_tokens: 2048,
      system: RECEIPT_SCAN_PROMPT,
      messages: [
        {
          role: "user",
          content: [
            contentBlock,
            {
              type: "text",
              text: "Please scan this receipt and extract all information.",
            },
          ],
        },
      ],
    });

    const textBlock = message.content.find((b) => b.type === "text");
    const rawText = textBlock ? textBlock.text : "{}";

    const jsonMatch = rawText.match(/\{[\s\S]*\}/);
    if (!jsonMatch) {
      return void res.status(500).json({ error: "Failed to parse receipt data" });
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(jsonMatch[0]);
    } catch {
      return void res.status(500).json({ error: "Failed to parse receipt data" });
    }
    res.json(normalizeReceiptScan(parsed));
  } catch (err) {
    console.error("AI receipt scan error:", err);
    res.status(500).json({ error: "Failed to scan receipt" });
  }
});

// Resolve the acting user's company for AI helpers. Mirrors the auth
// precedence in `makeAiAuth`: an admin/PM/foreman session already has
// `req.user.companyId`; a plain worker bearer (which never populates
// `req.user`) is resolved from the Authorization token here.
async function resolveAiCompanyId(req: Request): Promise<number | null> {
  const fromUser = (req.user as { companyId?: number } | undefined)?.companyId;
  if (typeof fromUser === "number") return fromUser;

  const h = req.headers["authorization"];
  const token = typeof h === "string" && h.startsWith("Bearer ") ? h.slice(7).trim() : "";
  if (!token) return null;
  try {
    const [worker] = await db
      .select({ companyId: workersTable.companyId })
      .from(workersTable)
      .where(eq(workersTable.token, token))
      .limit(1);
    return worker?.companyId ?? null;
  } catch {
    return null;
  }
}

// Scan-time fuzzy duplicate catcher. Given the fields extracted from a freshly
// scanned (or manually entered) receipt, return existing expenses in the same
// company that look like the SAME purchase — exact amount, a nearby date, and
// a similar vendor/description or matching category. This is read-only and
// writes nothing: the client shows the matches and lets the user decide to
// "Save anyway" or "Skip — already entered". The exact-match hard guard in the
// expense-save routes remains the final safety net.
router.post("/ai/check-duplicate-expense", requireAiAuthAnyWorker, async (req, res) => {
  try {
    const { amount, date, category, description } = req.body ?? {};
    const numAmount = typeof amount === "number" ? amount : Number(amount);
    if (!Number.isFinite(numAmount)) {
      return void res.status(400).json({ error: "A finite amount is required" });
    }
    const dateStr = typeof date === "string" ? date.trim() : "";
    if (!dateStr) {
      return void res.status(400).json({ error: "date is required" });
    }
    const categoryStr = typeof category === "string" ? category : "";
    const descriptionStr = typeof description === "string" ? description : "";

    const companyId = await resolveAiCompanyId(req);
    if (companyId == null) {
      return void res.status(401).json({ error: "Sign in required to use AI features." });
    }

    const candidates = await findDuplicateExpenseCandidates(
      companyId,
      numAmount,
      dateStr,
      categoryStr,
      descriptionStr,
    );
    res.json({ candidates });
  } catch (err) {
    console.error("AI duplicate-expense check error:", err);
    res.status(500).json({ error: "Failed to check for duplicate receipts" });
  }
});

const BANK_STATEMENT_PROMPT = `You are an expert bookkeeping assistant for a masonry and concrete contracting company. You are given a bank or credit-card statement (PDF). Extract every MONEY-OUT transaction — purchases, payments, withdrawals, fees, charges. These become business expenses.

RULES:
- Only include money LEAVING the account (debits, purchases, charges, withdrawals, fees). IGNORE deposits, incoming payments, credits, refunds, transfers IN, and running-balance lines.
- amount: a positive number for the money spent (drop any minus sign or parentheses). No currency symbols or commas.
- date: the transaction/posting date, formatted YYYY-MM-DD. If the year is not printed on the line, infer it from the statement period.
- description: the merchant/payee text as printed, cleaned up (trim card numbers and trailing reference codes when obvious).
- category: classify each into ONE of:
  - "materials" — building supplies, concrete, cement, rebar, lumber, hardware stores (Home Depot, Lowe's, etc.), tools, equipment
  - "labor" — subcontractors, temp-labor agencies, payroll services
  - "overhead" — fuel, vehicle, insurance, rent, utilities, phone, software, office, permits, bank fees, and anything else business-related that isn't materials or labor
- If you cannot read a field, make your best guess; if a line is clearly not an expense, omit it.

Respond with ONLY valid JSON in this exact shape:
{
  "transactions": [
    { "date": "2025-01-15", "description": "Home Depot #234", "amount": 128.45, "category": "materials" }
  ]
}`;

// Parse a bank/credit-card statement PDF into a list of money-out
// transactions. Read-only — writes nothing. The caller (bookkeeping page)
// then runs these through the duplicate cross-reference and imports only the
// not-yet-recorded ones as general overhead expenses.
router.post("/ai/parse-bank-statement", requireAiAuthPmForeman, async (req, res) => {
  if (!(await requireAiCredit(res.locals.aiCompanyId as number | null | undefined, res))) return;
  try {
    const { file, mimeType } = req.body ?? {};
    if (!file || typeof file !== "string") {
      return void res.status(400).json({ error: "A base64-encoded PDF is required" });
    }
    if ((mimeType || "application/pdf") !== "application/pdf") {
      return void res.status(400).json({ error: "Only PDF bank statements are supported" });
    }

    const message = await anthropic.messages.create({
      model: "claude-sonnet-4-5",
      max_tokens: 8192,
      system: BANK_STATEMENT_PROMPT,
      messages: [
        {
          role: "user",
          content: [
            {
              type: "document",
              source: { type: "base64", media_type: "application/pdf", data: file },
            },
            {
              type: "text",
              text: "Extract every money-out transaction from this statement as expenses.",
            },
          ],
        },
      ],
    });

    const textBlock = message.content.find((b) => b.type === "text");
    const rawText = textBlock && textBlock.type === "text" ? textBlock.text : "{}";
    const jsonMatch = rawText.match(/\{[\s\S]*\}/);
    if (!jsonMatch) {
      return void res.status(500).json({ error: "Failed to read the bank statement" });
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(jsonMatch[0]);
    } catch {
      return void res.status(500).json({ error: "Failed to parse the bank statement" });
    }

    const rawTxns = (parsed as { transactions?: unknown }).transactions;
    const CATS = new Set(["materials", "labor", "overhead"]);
    const transactions = (Array.isArray(rawTxns) ? rawTxns : [])
      .map((t) => {
        const row = t as Record<string, unknown>;
        const amount = Number(row.amount);
        const date = typeof row.date === "string" ? row.date.trim() : "";
        const description = typeof row.description === "string" ? row.description.trim() : "";
        const catRaw = typeof row.category === "string" ? row.category.trim().toLowerCase() : "";
        const category = CATS.has(catRaw) ? catRaw : "overhead";
        return { date, description, amount: Math.abs(amount), category };
      })
      .filter((t) => t.date && t.description && Number.isFinite(t.amount) && t.amount > 0);

    res.json({ transactions });
  } catch (err) {
    console.error("AI bank-statement parse error:", err);
    res.status(500).json({ error: "Failed to read the bank statement" });
  }
});

function stairEstimatePrompt(p: StairPricing): string {
  return `You are a senior estimator for a masonry & concrete contractor. From a few basic field measurements, produce a complete, realistic cost estimate for a concrete stair job. Estimate EVERYTHING the customer did not provide (concrete volume, rebar/mesh, form lumber & hardware, gravel base, labor hours, etc.) using professional judgement.

PRICING RULES — use these exactly:
- Crew: $${p.crewRatePerHour}/hr combined for the crew.
- Overhead: $${p.overheadPerDay} per crew-day on site. crewDays = ceil(total labor hours / 8), minimum 1.
- Ready-mix concrete: about $220 per cubic yard, with a $500 short-load minimum when under 2 cubic yards.
- Gravel base ~4" under the footprint at about $45/ton.
- Profit markup: ${p.markupPercent}% applied on top of (materials + labor + overhead).
- Round the final customer total to the nearest $25.

STEP TYPES:
- monolithic: full solid concrete pour (most concrete).
- base_infill: formed over a compacted base, roughly 75% of solid volume.
- cmu_overlay: CMU block core with a concrete cap/overlay, roughly 35% of solid volume plus block material.

Keep numbers internally consistent:
materialTotal = sum(materials[].cost); laborCost = laborHours * ${p.crewRatePerHour}; overhead = ${p.overheadPerDay} * crewDays; subtotal = materialTotal + laborCost + overhead; markup = subtotal * ${p.markupPercent / 100}; total = round-to-nearest-25(subtotal + markup).

Respond with ONLY valid JSON in this exact shape (numbers only, no $ signs or commas):
{
  "concreteYards": number,
  "laborHours": number,
  "crewDays": number,
  "materials": [ { "label": "Concrete (X yd³)", "cost": number } ],
  "materialTotal": number,
  "laborCost": number,
  "overhead": number,
  "subtotal": number,
  "markup": number,
  "total": number,
  "description": "one concise line describing the scope, suitable for a quote line item",
  "assumptions": ["short note for each value you estimated"]
}`;
}

const STAIR_TYPE_LABELS: Record<string, string> = {
  monolithic: "Monolithic pour",
  base_infill: "Base infill",
  cmu_overlay: "CMU block fill",
};

// The documented shape the stair calculator UI consumes (see `StairEstimate`
// in artifacts/masonry-crm/src/components/stair-calculator-dialog.tsx). Every
// numeric field feeds a quote line item's price, so a malformed model
// response must never leak NaN or wrong-typed values through.
interface StairEstimateResult {
  concreteYards: number;
  laborHours: number;
  crewDays: number;
  materials: { label: string; cost: number }[];
  materialTotal: number;
  laborCost: number;
  overhead: number;
  subtotal: number;
  markup: number;
  total: number;
  description: string;
  assumptions: string[];
}

// Default stair-pricing constants (a company can override them in Settings).
// The prompt and normalizeStairEstimate always use the same StairPricing.
const STAIR_CREW_RATE_PER_HOUR = 70; // 2 workers × $35/hr
const STAIR_OVERHEAD_PER_CREW_DAY = 750;
const STAIR_MARKUP_RATE = 0.25;

type StairPricing = { crewRatePerHour: number; overheadPerDay: number; markupPercent: number };

async function stairPricingFor(companyId: number | null | undefined): Promise<StairPricing> {
  const p = companyId ? await getCompanyPricing(companyId) : null;
  return {
    crewRatePerHour: p?.crewRatePerHour ?? STAIR_CREW_RATE_PER_HOUR,
    overheadPerDay: p?.overheadPerDay ?? STAIR_OVERHEAD_PER_CREW_DAY,
    markupPercent: p?.markupPercent ?? Math.round(STAIR_MARKUP_RATE * 100),
  };
}

// Like toFiniteNumberOrNull, but defaults to 0 and clamps negatives — stair
// estimate numbers are summed straight into pricing, so a missing/garbage/
// negative field becomes a safe 0 rather than null.
function toFiniteNumberOr0(v: unknown): number {
  const n = toFiniteNumberOrNull(v) ?? 0;
  return n > 0 ? n : 0;
}

function roundToNearest25(n: number): number {
  return Math.round(n / 25) * 25;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function normalizeStairMaterials(v: unknown): StairEstimateResult["materials"] {
  if (!Array.isArray(v)) return [];
  return v
    .map((item) => {
      const row = (item && typeof item === "object" ? item : {}) as Record<string, unknown>;
      const label = toTrimmedStringOrNull(row.label) ?? "";
      const cost = toFiniteNumberOr0(row.cost);
      return { label, cost };
    })
    .filter((m) => m.label !== "");
}

function normalizeAssumptions(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  return v
    .map((a) => toTrimmedStringOrNull(a))
    .filter((a): a is string => a !== null);
}

// Coerce whatever the model produced into the documented StairEstimateResult
// shape, then RE-DERIVE every pricing figure from the base quantities using
// the RCC pricing constants, ignoring whatever totals the model claimed:
//   materialTotal = sum(materials[].cost)
//   laborCost     = laborHours × $70/hr
//   crewDays      = ceil(laborHours / 8), min 1 (when there is any work)
//   overhead      = $750 × crewDays
//   subtotal      = materialTotal + laborCost + overhead
//   markup        = subtotal × 25%
//   total         = subtotal + markup, rounded to the nearest $25
// So a malformed or internally inconsistent model response can never leak a
// NaN, negative, or doesn't-add-up price into a quote line item.
function normalizeStairEstimate(parsed: unknown, pricing?: StairPricing): StairEstimateResult {
  const row = (parsed && typeof parsed === "object" ? parsed : {}) as Record<string, unknown>;

  const materials = normalizeStairMaterials(row.materials);
  const laborHours = toFiniteNumberOr0(row.laborHours);

  const materialTotal = round2(materials.reduce((sum, m) => sum + m.cost, 0));
  const crewRate = pricing?.crewRatePerHour ?? STAIR_CREW_RATE_PER_HOUR;
  const laborCost = round2(laborHours * crewRate);
  const hasWork = laborHours > 0 || materialTotal > 0;
  const crewDays = hasWork ? Math.max(1, Math.ceil(laborHours / 8)) : 0;
  const overhead = (pricing?.overheadPerDay ?? STAIR_OVERHEAD_PER_CREW_DAY) * crewDays;
  const subtotal = round2(materialTotal + laborCost + overhead);
  const markup = round2(subtotal * (pricing ? pricing.markupPercent / 100 : STAIR_MARKUP_RATE));
  const total = roundToNearest25(subtotal + markup);

  return {
    concreteYards: toFiniteNumberOr0(row.concreteYards),
    laborHours,
    crewDays,
    materials,
    materialTotal,
    laborCost,
    overhead,
    subtotal,
    markup,
    total,
    description: toTrimmedStringOrNull(row.description) ?? "",
    assumptions: normalizeAssumptions(row.assumptions),
  };
}

router.post("/ai/estimate-stairs", requireAiAuthPmForeman, async (req, res) => {
  if (!(await requireAiCredit(res.locals.aiCompanyId as number | null | undefined, res))) return;
  try {
    const { stepType, numSteps, lengthFt, widthFt, heightIn, topPadSqFt } = req.body;
    const steps = Number(numSteps);
    if (!Number.isFinite(steps) || steps <= 0) {
      return void res.status(400).json({ error: "numSteps is required" });
    }

    const pricing = await stairPricingFor(res.locals.aiCompanyId as number | null | undefined);
    const typeLabel = STAIR_TYPE_LABELS[stepType] || "Monolithic pour";
    const userMsg = `Concrete stair job:
- Step type: ${typeLabel} (${stepType || "monolithic"})
- Number of steps: ${steps}
- Overall length / run: ${Number(lengthFt) || 0} ft
- Overall width: ${Number(widthFt) || 0} ft
- Total height / rise: ${Number(heightIn) || 0} in
- Top pad / landing: ${Number(topPadSqFt) || 0} sq ft`;

    const message = await anthropic.messages.create({
      model: "claude-sonnet-4-5",
      max_tokens: 2048,
      system: stairEstimatePrompt(pricing),
      messages: [{ role: "user", content: userMsg }],
    });

    const textBlock = message.content.find((b) => b.type === "text");
    const rawText = textBlock ? textBlock.text : "{}";
    const jsonMatch = rawText.match(/\{[\s\S]*\}/);
    if (!jsonMatch) {
      return void res.status(500).json({ error: "Failed to parse estimate" });
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(jsonMatch[0]);
    } catch {
      return void res.status(500).json({ error: "Failed to parse estimate" });
    }
    res.json(normalizeStairEstimate(parsed, pricing));
  } catch (err) {
    console.error("AI stair estimate error:", err);
    res.status(500).json({ error: "Failed to generate estimate" });
  }
});

const BLOCK_WALL_ESTIMATE_PROMPT = `You are a senior estimator for a masonry & concrete contractor. Given a wall's total square footage and its material type (brick, stone, or CMU block), estimate:

1. mortarBags — how many 60 lb bags of mortar the job needs. Use professional coverage rates (roughly: standard modular brick ~7 SF per bag, natural stone ~8 SF per bag, 8" CMU block ~12.5 SF per bag), then round UP to a whole bag and include modest waste.
2. days — how many full working days the job takes with an appropriately sized crew for a wall this size. Round up to a whole day, minimum 1.
3. crewSize — the crew size you assumed for that duration.

Respond with ONLY valid JSON in this exact shape (plain numbers, no units, no $ signs):
{
  "mortarBags": number,
  "days": number,
  "crewSize": number,
  "assumptions": ["short note for each value you estimated"]
}`;

const BLOCK_WALL_MATERIALS = new Set(["brick", "stone", "block"]);

// Deterministic fallback coverage (SF per 60 lb bag) and production rate used
// when the model returns garbage for a quantity — mirrors the guidance in the
// prompt so a bad model response degrades to a sane, non-zero estimate
// instead of a $0 mortar/overhead line.
const BLOCK_WALL_FALLBACK_SF_PER_BAG: Record<string, number> = {
  brick: 7,
  stone: 8,
  block: 12.5,
};
const BLOCK_WALL_FALLBACK_SF_PER_DAY = 200;

// The documented shape the Block/Brick calculator UI consumes (see
// `BlockWallEstimate` in
// artifacts/masonry-crm/src/components/block-brick-calculator-dialog.tsx).
// Both numbers feed straight into quote pricing (bags × $90, days × $750),
// so a malformed model response must never leak NaN/zero/garbage through.
interface BlockWallEstimateResult {
  mortarBags: number;
  days: number;
  crewSize: number;
  assumptions: string[];
}

// Coerce the model response into whole, positive quantities; when a quantity
// is missing/garbage/non-positive, fall back to the deterministic heuristic
// for the given wall so pricing is never silently zeroed.
function normalizeBlockWallEstimate(
  parsed: unknown,
  sqft: number,
  materialType: string,
): BlockWallEstimateResult {
  const row = (parsed && typeof parsed === "object" ? parsed : {}) as Record<string, unknown>;

  const fallbackBags = Math.max(1, Math.ceil(sqft / (BLOCK_WALL_FALLBACK_SF_PER_BAG[materialType] ?? 8)));
  const fallbackDays = Math.max(1, Math.ceil(sqft / BLOCK_WALL_FALLBACK_SF_PER_DAY));

  const rawBags = toFiniteNumberOrNull(row.mortarBags);
  const rawDays = toFiniteNumberOrNull(row.days);
  const rawCrew = toFiniteNumberOrNull(row.crewSize);

  return {
    mortarBags: rawBags !== null && rawBags > 0 ? Math.ceil(rawBags) : fallbackBags,
    days: rawDays !== null && rawDays > 0 ? Math.ceil(rawDays) : fallbackDays,
    crewSize: rawCrew !== null && rawCrew > 0 ? Math.round(rawCrew) : 3,
    assumptions: normalizeAssumptions(row.assumptions),
  };
}

router.post("/ai/estimate-block-wall", requireAiAuthPmForeman, async (req, res) => {
  if (!(await requireAiCredit(res.locals.aiCompanyId as number | null | undefined, res))) return;
  try {
    const { sqft, materialType } = req.body ?? {};
    const wallSqft = Number(sqft);
    if (!Number.isFinite(wallSqft) || wallSqft <= 0) {
      return void res.status(400).json({ error: "A positive wall sqft is required" });
    }
    const material = typeof materialType === "string" && BLOCK_WALL_MATERIALS.has(materialType)
      ? materialType
      : "block";

    const message = await anthropic.messages.create({
      model: "claude-sonnet-4-5",
      max_tokens: 1024,
      system: BLOCK_WALL_ESTIMATE_PROMPT,
      messages: [
        {
          role: "user",
          content: `Masonry wall:\n- Material: ${material}\n- Total wall area: ${wallSqft} sq ft`,
        },
      ],
    });

    const textBlock = message.content.find((b) => b.type === "text");
    const rawText = textBlock ? textBlock.text : "{}";
    const jsonMatch = rawText.match(/\{[\s\S]*\}/);

    let parsed: unknown = {};
    if (jsonMatch) {
      try {
        parsed = JSON.parse(jsonMatch[0]);
      } catch {
        parsed = {};
      }
    }
    // No parseable JSON degrades to the deterministic fallback quantities
    // rather than a hard failure — the estimator still gets a usable price.
    res.json(normalizeBlockWallEstimate(parsed, wallSqft, material));
  } catch (err) {
    console.error("AI block-wall estimate error:", err);
    res.status(500).json({ error: "Failed to generate estimate" });
  }
});

router.post("/ai/suggest-scope", requireAiAuthPmForeman, async (req, res) => {
  if (!(await requireAiCredit(res.locals.aiCompanyId as number | null | undefined, res))) return;
  try {
    const { description, projectType, clientName } = req.body;
    if (!description || typeof description !== "string") {
      return void res.status(400).json({ error: "description is required" });
    }

    const message = await anthropic.messages.create({
      model: "claude-sonnet-4-5",
      max_tokens: 1024,
      system: `You are a professional estimator for a masonry, concrete, and asphalt contracting company. Generate a clean, professional scope of work based on the user's brief description. Keep it concise (3-6 sentences). Include materials, methods, and deliverables when possible. Do not include pricing. Write in a direct, professional tone suitable for a client-facing quote document. Do not include headers or bullet points — write it as a flowing paragraph.`,
      messages: [
        {
          role: "user",
          content: `Project type: ${projectType || "General"}\nClient: ${clientName || "N/A"}\nDescription: ${description}`,
        },
      ],
    });

    const textBlock = message.content.find((b) => b.type === "text");
    // Coerce whatever the model produced into a clean, trimmed string so the
    // quote/scope UI always receives a well-typed value — never null,
    // undefined, or a non-string (empty string is the safe fallback).
    const suggestion = toTrimmedStringOrNull(textBlock?.text) ?? "";
    res.json({ suggestion });
  } catch (err) {
    console.error("AI scope suggestion error:", err);
    res.status(500).json({ error: "Failed to generate suggestion" });
  }
});

export default router;
