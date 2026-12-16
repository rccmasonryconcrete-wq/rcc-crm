// Each company's estimating calculator pricing.
//   GET /company-pricing  — anyone signed in to the company (calculators)
//   PUT /company-pricing  — company admins (Settings)
// Blank values mean "use the calculator's built-in default".
import { Router, type IRouter, type Request, type Response } from "express";
import { z } from "zod";
import { db, companiesTable } from "@workspace/db";
import { eq } from "drizzle-orm";
import { getSession, getSessionId } from "../lib/auth";

const router: IRouter = Router();

const columns = {
  overheadPerDay: companiesTable.overheadPerDay,
  markupPercent: companiesTable.markupPercent,
  crewRatePerHour: companiesTable.crewRatePerHour,
};

export type CompanyPricing = {
  overheadPerDay: number | null;
  markupPercent: number | null;
  crewRatePerHour: number | null;
};

export async function getCompanyPricing(companyId: number): Promise<CompanyPricing> {
  try {
    const [row] = await db.select(columns).from(companiesTable).where(eq(companiesTable.id, companyId));
    return row ?? { overheadPerDay: null, markupPercent: null, crewRatePerHour: null };
  } catch {
    return { overheadPerDay: null, markupPercent: null, crewRatePerHour: null };
  }
}

router.get("/company-pricing", async (req: Request, res: Response) => {
  const companyId = req.user?.companyId;
  if (!companyId) { res.status(401).json({ error: "Unauthorized" }); return; }
  res.json(await getCompanyPricing(companyId));
});

const money = (max: number, label: string) =>
  z.number().int(`${label} must be a whole number`).min(0, `${label} can't be negative`).max(max, `${label} is too high`).nullable().optional();

const Body = z.object({
  overheadPerDay: money(100000, "Overhead per day"),
  markupPercent: money(500, "Markup"),
  crewRatePerHour: money(10000, "Crew rate"),
});

router.put("/company-pricing", async (req: Request, res: Response) => {
  const sid = getSessionId(req);
  const session = sid ? await getSession(sid) : null;
  if (!session?.pinVerified || session.verifiedPortal !== "admin" || !session.companyId) {
    res.status(403).json({ error: "Admin access required" });
    return;
  }
  const parsed = Body.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message ?? "Invalid request" });
    return;
  }
  const updates: Partial<CompanyPricing> & { updatedAt: Date } = { updatedAt: new Date() };
  for (const k of ["overheadPerDay", "markupPercent", "crewRatePerHour"] as const) {
    if (parsed.data[k] !== undefined) updates[k] = parsed.data[k] ?? null;
  }
  const [row] = await db
    .update(companiesTable)
    .set(updates)
    .where(eq(companiesTable.id, session.companyId))
    .returning(columns);
  res.json(row);
});

export default router;
