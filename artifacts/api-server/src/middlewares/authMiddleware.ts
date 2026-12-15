import { type Request, type Response, type NextFunction } from "express";
import type { AuthUser } from "@workspace/api-zod";
import { db, companiesTable, workersTable } from "@workspace/db";
import { eq } from "drizzle-orm";
import {
  clearSession,
  getSessionId,
  getSession,
} from "../lib/auth";

// Worker roles that are allowed to act through admin endpoints. Foremen
// and project managers run their crews end-to-end and need the same
// office views (Operations, Lead Pipeline, etc.) as admins. Plain
// `member` workers stay restricted to the worker portal.
const PM_ROLES = new Set(["project_manager", "foreman"]);

// Per product decision: foremen and project managers see the same
// portal as the admin, so their worker tokens authorize against every
// admin API endpoint (except the auth lifecycle, which is handled
// separately by skipping /api/auth before this check ever runs).
function isForemanAllowedRequest(path: string, _method: string): boolean {
  // PM/foreman worker tokens are allowed to authenticate against the
  // entire admin API surface. Per-route admin gates (e.g. requireAdmin
  // on /api/audit-log) are then responsible for returning 403 when a
  // worker token shouldn't see the resource — keeping authn (401 vs
  // authenticated) and authz (403) cleanly separated.
  return path.startsWith("/api/") || path === "/api";
}

function getBearerToken(req: Request): string | undefined {
  const h = req.headers["authorization"];
  if (typeof h !== "string" || !h.startsWith("Bearer ")) return undefined;
  const t = h.slice(7).trim();
  return t || undefined;
}

// Result of trying to interpret a Bearer token as a worker token.
//  - "not_worker": the token isn't in `workersTable` at all → caller may
//    fall through and treat the bearer as a session id instead.
//  - "handled": the token matched a worker; the request is fully decided
//    (either authorized as that worker, or rejected because the worker
//    isn't a PM/foreman / isn't active). Caller must NOT then try to
//    resolve the same bearer as a session id, because that would clear
//    cookies and corrupt the user's admin session in mixed-credential
//    browsers (foreman + leftover admin cookie).
type WorkerTokenOutcome = "not_worker" | "handled";

async function tryAuthorizeWorkerToken(
  req: Request,
  token: string,
): Promise<WorkerTokenOutcome> {
  const [worker] = await db
    .select()
    .from(workersTable)
    .where(eq(workersTable.token, token))
    .limit(1);
  if (!worker) return "not_worker";
  if (worker.status && worker.status !== "active") return "handled";
  if (!PM_ROLES.has(worker.role)) return "handled";
  // Even for PM/foreman workers, only authorize against the allowlisted
  // admin API surface. Anything else (bookkeeping, accounting, tax,
  // schedule, reminders, etc.) stays admin-only and the request is
  // marked "handled" so we don't fall through to session resolution
  // with this same bearer.
  if (!isForemanAllowedRequest(req.path, req.method)) return "handled";

  const [company] = await db
    .select({ id: companiesTable.id, name: companiesTable.name })
    .from(companiesTable)
    .where(eq(companiesTable.id, worker.companyId))
    .limit(1);
  if (!company) return "handled";

  req.user = {
    id: `worker:${worker.id}`,
    email: worker.email ?? null,
    firstName: worker.name ?? null,
    lastName: null,
    profileImageUrl: null,
    companyId: company.id,
    companyName: company.name,
    // Explicit authorization claim: this identity is a worker bearer token
    // (PM/foreman), NOT an office-admin session. Admin-only gates must key
    // on this claim, not on parsing the id prefix.
    isWorkerToken: true,
  };
  return "handled";
}

declare global {
  namespace Express {
    interface User extends AuthUser {
      companyId?: number;
      companyName?: string;
      // True when the identity came from a worker bearer token (PM/foreman)
      // rather than an office-admin session. Admin-only routes must gate on
      // this explicit claim.
      isWorkerToken?: boolean;
    }

    interface Request {
      isAuthenticated(): this is AuthedRequest;

      user?: User | undefined;
    }

    export interface AuthedRequest {
      user: User;
    }
  }
}

export async function authMiddleware(
  req: Request,
  res: Response,
  next: NextFunction,
) {
  req.isAuthenticated = function (this: Request) {
    return this.user != null;
  } as Request["isAuthenticated"];

  // Resolve the request's auth in this order so foremen/PMs work even
  // when an admin cookie sid lingers in the same browser:
  //   1. If Authorization: Bearer is a worker token, use it (or reject
  //      it for non-PM roles) and stop. We never then treat that bearer
  //      as a session id, which would clear the admin cookie.
  //   2. Otherwise resolve the request via session id (cookie sid first,
  //      falling back to bearer-as-sid for clients that send it that
  //      way).
  const bearer = getBearerToken(req);
  if (bearer) {
    const outcome = await tryAuthorizeWorkerToken(req, bearer);
    if (outcome === "handled") {
      next();
      return;
    }
  }

  const cookieSid: string | undefined = req.cookies?.["sid"];
  const sid = cookieSid ?? (bearer ? getSessionId(req) : undefined);

  if (!sid) {
    next();
    return;
  }

  const session = await getSession(sid);
  if (!session?.user) {
    // Only clear cookie-backed sids. A stray bearer that turned out not
    // to be a worker token (and not a real session) must not trigger
    // cookie clearing — that would log out an admin user signed in via
    // cookie in the same browser.
    if (cookieSid && sid === cookieSid) {
      await clearSession(res, sid);
    }
    next();
    return;
  }

  if (!session.pinVerified) {
    next();
    return;
  }

  // Defend against stale sessions that reference a company row that no
  // longer exists (e.g. the prod data wipe on 2026-05-01 left sessions
  // pointing at a deleted companyId=1, which then produced confusing
  // foreign-key errors on every INSERT). If the referenced company is
  // gone, clear the session so the user is forced to re-authenticate
  // against a real company instead of silently writing rows that will
  // fail FK constraints.
  if (typeof session.companyId === "number") {
    const [company] = await db
      .select({ id: companiesTable.id })
      .from(companiesTable)
      .where(eq(companiesTable.id, session.companyId))
      .limit(1);
    if (!company) {
      await clearSession(res, sid);
      next();
      return;
    }
  }

  req.user = {
    ...session.user,
    companyId: session.companyId,
    companyName: session.companyName,
  };
  next();
}
