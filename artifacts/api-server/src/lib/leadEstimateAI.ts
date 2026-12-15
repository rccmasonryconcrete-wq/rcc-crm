import Anthropic from "@anthropic-ai/sdk";
import type { MaterialLineItem, LaborLineItem } from "@workspace/db";

// Reuse the same client configuration as routes/ai.ts: the Replit AI
// Integrations proxy when present, otherwise the company's own key.
const anthropic = new Anthropic({
  baseURL: process.env.AI_INTEGRATIONS_ANTHROPIC_BASE_URL || undefined,
  apiKey: process.env.AI_INTEGRATIONS_ANTHROPIC_API_KEY || process.env.ANTHROPIC_API_KEY,
});

export const LEAD_ESTIMATE_MODEL = "claude-sonnet-4-5";

export type LeadEstimateInput = {
  projectType?: string | null;
  scopeDetails: string;
  address?: string | null;
  estimatedValue?: string | null;
  clientName?: string | null;
  // Questions Claude previously asked plus the office's answers (aligned by
  // index). Provided on a follow-up call so it can finish the estimate.
  priorQuestions?: string[];
  answers?: string[];
};

export type LeadEstimateResult =
  | { needsInput: true; questions: string[] }
  | {
      needsInput: false;
      materials: MaterialLineItem[];
      materialsBudget: number;
      laborHours: number;
      laborBreakdown: LaborLineItem[];
      summary: string;
    };

const SYSTEM_PROMPT = `You are a senior estimator for RCC, a masonry, concrete, and asphalt contracting company. Your job is to turn a project scope into (1) a complete material shopping list with realistic CURRENT MARKET PRICES and (2) a labor-hours estimate broken down by task, so the project manager knows exactly what to buy and how long the job should take.

RULES:
- Estimate EVERYTHING needed to complete the job using professional judgement — concrete/ready-mix, rebar/mesh, form lumber & hardware, gravel/base, sand, block/brick, mortar, sealant, fuel/small tools/consumables, disposal, etc. Include quantities and units.
- Prices are your best estimate of current market/retail prices (Home Depot / Lowe's / local supplier level). Do NOT invent a company price list — estimate real-world prices.
- Every material line has: name, quantity (number), unit (e.g. "cu yd", "bag", "each", "ton", "board", "sq ft"), unitPrice (number, dollars), total (number = quantity * unitPrice, rounded to cents).
- materialsBudget = the sum of all material line totals.
- Labor: give a breakdown of the major tasks with hours for each (task, hours). laborHours = the sum of all task hours. Assume a typical crew and realistic productivity.
- If — and only if — critical information is missing that materially changes the material quantities or hours (e.g. square footage, thickness, wall height, linear feet, finish type, access/site conditions), DO NOT guess. Instead ask concise clarifying questions.
- When answers to your earlier questions are provided, use them and produce the full estimate; only ask again if something is still genuinely blocking.

OUTPUT: Respond with ONLY valid JSON, no markdown, in EXACTLY one of these two shapes (numbers only, no $ signs or commas):

If you need more info:
{ "needsInput": true, "questions": ["short question 1", "short question 2"] }

If you can estimate:
{
  "needsInput": false,
  "materials": [ { "name": "Ready-mix concrete", "quantity": 3, "unit": "cu yd", "unitPrice": 220, "total": 660 } ],
  "materialsBudget": 660,
  "laborHours": 24,
  "laborBreakdown": [ { "task": "Form and prep", "hours": 8 }, { "task": "Pour and finish", "hours": 16 } ],
  "summary": "One short paragraph noting key assumptions you made."
}`;

function round2(n: number): number {
  return Math.round((Number.isFinite(n) ? n : 0) * 100) / 100;
}

function toNum(v: unknown): number {
  const n = typeof v === "number" ? v : parseFloat(String(v));
  return Number.isFinite(n) ? n : 0;
}

function normalizeMaterials(raw: unknown): MaterialLineItem[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .map((r): MaterialLineItem => {
      const item = (r ?? {}) as Record<string, unknown>;
      const quantity = round2(toNum(item.quantity));
      const unitPrice = round2(toNum(item.unitPrice));
      const providedTotal = item.total != null ? round2(toNum(item.total)) : NaN;
      const total = Number.isFinite(providedTotal) && providedTotal > 0
        ? providedTotal
        : round2(quantity * unitPrice);
      return {
        name: String(item.name ?? "").trim() || "Item",
        quantity,
        unit: String(item.unit ?? "").trim() || "each",
        unitPrice,
        total,
      };
    })
    .filter((m) => m.name.length > 0);
}

function normalizeLabor(raw: unknown): LaborLineItem[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .map((r): LaborLineItem => {
      const item = (r ?? {}) as Record<string, unknown>;
      return {
        task: String(item.task ?? "").trim() || "Labor",
        hours: round2(toNum(item.hours)),
      };
    })
    .filter((l) => l.task.length > 0);
}

// Calls Claude and returns a normalized result. Throws on a transport or
// unparseable-response failure so the caller can surface a 502.
export async function generateLeadEstimate(input: LeadEstimateInput): Promise<LeadEstimateResult> {
  const lines: string[] = [];
  lines.push(`Project type: ${input.projectType || "General"}`);
  if (input.clientName) lines.push(`Client: ${input.clientName}`);
  if (input.address) lines.push(`Address: ${input.address}`);
  if (input.estimatedValue) lines.push(`Rough budget the office expects: ${input.estimatedValue}`);
  lines.push("");
  lines.push("Scope of work:");
  lines.push(input.scopeDetails.trim());

  if (input.priorQuestions && input.priorQuestions.length > 0) {
    lines.push("");
    lines.push("Earlier you asked these clarifying questions and the office answered:");
    input.priorQuestions.forEach((q, i) => {
      const a = input.answers?.[i];
      lines.push(`Q: ${q}`);
      lines.push(`A: ${a && a.trim() ? a.trim() : "(no answer given — use professional judgement)"}`);
    });
    lines.push("");
    lines.push("Now produce the full estimate. Only ask again if something is still genuinely blocking.");
  }

  const message = await anthropic.messages.create({
    model: LEAD_ESTIMATE_MODEL,
    max_tokens: 4096,
    system: SYSTEM_PROMPT,
    messages: [{ role: "user", content: lines.join("\n") }],
  });

  const textBlock = message.content.find((b) => b.type === "text");
  const rawText = textBlock && textBlock.type === "text" ? textBlock.text : "";
  const jsonMatch = rawText.match(/\{[\s\S]*\}/);
  if (!jsonMatch) {
    throw new Error("Could not parse an estimate from the AI response");
  }

  const parsed = JSON.parse(jsonMatch[0]) as Record<string, unknown>;

  if (parsed.needsInput === true || (Array.isArray(parsed.questions) && !parsed.materials)) {
    const questions = Array.isArray(parsed.questions)
      ? parsed.questions.map((q) => String(q).trim()).filter((q) => q.length > 0)
      : [];
    // If it claimed to need input but gave no questions, fall through to a
    // generic prompt so the office is never stuck with an empty box.
    if (questions.length > 0) {
      return { needsInput: true, questions };
    }
  }

  const materials = normalizeMaterials(parsed.materials);
  const laborBreakdown = normalizeLabor(parsed.laborBreakdown);
  const budgetProvided = parsed.materialsBudget != null ? round2(toNum(parsed.materialsBudget)) : NaN;
  const materialsBudget = Number.isFinite(budgetProvided) && budgetProvided > 0
    ? budgetProvided
    : round2(materials.reduce((sum, m) => sum + m.total, 0));
  const hoursProvided = parsed.laborHours != null ? round2(toNum(parsed.laborHours)) : NaN;
  const laborHours = Number.isFinite(hoursProvided) && hoursProvided > 0
    ? hoursProvided
    : round2(laborBreakdown.reduce((sum, l) => sum + l.hours, 0));

  return {
    needsInput: false,
    materials,
    materialsBudget,
    laborHours,
    laborBreakdown,
    summary: String(parsed.summary ?? "").trim(),
  };
}
