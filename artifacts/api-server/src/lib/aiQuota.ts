// Monthly AI allowance per company, so a heavy user on the $19 plan can't
// cost more in AI fees than they pay.
//
// - Each AI action (receipt scan, estimate, scope writer, marketing run…)
//   uses one credit. Default 200 a month (AI_MONTHLY_LIMIT), counted per
//   calendar month (UTC).
// - Exempt companies (the owner's own) are unlimited.
// - Only enforced once billing is switched on (same switch as subscriptions).
import type { Response } from "express";
import { pool } from "@workspace/db";
import { billingEnforced, exemptCompanyIds } from "./billing";

export const DEFAULT_AI_MONTHLY_LIMIT = 200;

export function aiMonthlyLimit(): number {
  const v = Number(process.env.AI_MONTHLY_LIMIT);
  return Number.isInteger(v) && v > 0 ? v : DEFAULT_AI_MONTHLY_LIMIT;
}

export function currentMonth(now: Date = new Date()): string {
  return now.toISOString().slice(0, 7); // "2027-01"
}

let tableReady: Promise<void> | null = null;
function ensureTable(): Promise<void> {
  if (!tableReady) {
    tableReady = pool
      .query(
        `CREATE TABLE IF NOT EXISTS ai_usage (
           company_id integer NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
           month text NOT NULL,
           count integer NOT NULL DEFAULT 0,
           PRIMARY KEY (company_id, month)
         )`,
      )
      .then(() => undefined)
      .catch((err) => {
        tableReady = null;
        throw err;
      });
  }
  return tableReady;
}

async function isExempt(companyId: number): Promise<boolean> {
  if (exemptCompanyIds().has(companyId)) return true;
  const r = await pool.query<{ subscription_status: string }>(
    `SELECT subscription_status FROM companies WHERE id = $1`,
    [companyId],
  );
  return r.rows[0]?.subscription_status === "exempt";
}

// Uses one credit. Returns false when the company is out of credits.
export async function consumeAiCredit(companyId: number | null | undefined): Promise<boolean> {
  if (!companyId || !billingEnforced()) return true;
  try {
    if (await isExempt(companyId)) return true;
    await ensureTable();
    const r = await pool.query(
      `INSERT INTO ai_usage (company_id, month, count) VALUES ($1, $2, 1)
       ON CONFLICT (company_id, month)
       DO UPDATE SET count = ai_usage.count + 1 WHERE ai_usage.count < $3
       RETURNING count`,
      [companyId, currentMonth(), aiMonthlyLimit()],
    );
    return (r.rowCount ?? 0) > 0;
  } catch (err) {
    // A counting problem should never block someone's work.
    console.error("[AI quota] check failed:", err);
    return true;
  }
}

export async function aiUsageThisMonth(companyId: number): Promise<{ used: number; limit: number; unlimited: boolean }> {
  const limit = aiMonthlyLimit();
  if (!billingEnforced()) return { used: 0, limit, unlimited: true };
  try {
    if (await isExempt(companyId)) return { used: 0, limit, unlimited: true };
    await ensureTable();
    const r = await pool.query<{ count: number }>(
      `SELECT count FROM ai_usage WHERE company_id = $1 AND month = $2`,
      [companyId, currentMonth()],
    );
    return { used: r.rows[0]?.count ?? 0, limit, unlimited: false };
  } catch {
    return { used: 0, limit, unlimited: false };
  }
}

export const AI_LIMIT_MESSAGE =
  "Your company has used this month's AI allowance. It resets on the 1st. Everything else keeps working.";

// For route handlers: uses a credit or answers 429 and returns false.
export async function requireAiCredit(companyId: number | null | undefined, res: Response): Promise<boolean> {
  if (await consumeAiCredit(companyId)) return true;
  res.status(429).json({ error: AI_LIMIT_MESSAGE, code: "ai_limit_reached" });
  return false;
}
