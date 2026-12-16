import type { Request, Response, NextFunction } from "express";
import { billingEnforced, companyHasAccess } from "../lib/billing";

// Locks the office API for a company whose free trial ran out (or whose
// subscription ended). Requests that aren't signed in to a company pass
// straight through — their own auth checks decide. Billing routes are
// mounted before this gate so a locked company can still subscribe.
export async function subscriptionGate(req: Request, res: Response, next: NextFunction) {
  const companyId = req.user?.companyId;
  if (!companyId || !billingEnforced()) { next(); return; }
  try {
    if (await companyHasAccess(companyId)) { next(); return; }
  } catch (err) {
    // Never lock people out because of a billing lookup error.
    console.error("[Billing] access check failed:", err);
    next();
    return;
  }
  res.status(402).json({
    error: "Your free trial has ended. Subscribe in Settings → Billing to keep using the CRM.",
    code: "subscription_required",
  });
}
