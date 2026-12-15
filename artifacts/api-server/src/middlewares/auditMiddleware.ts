import { type Request, type Response, type NextFunction } from "express";
import {
  db,
  auditLogTable,
  workersTable,
  leadsTable,
  jobsTable,
  clientsTable,
  estimatesTable,
  invoicesTable,
  materialsTable,
  scheduleTable,
  notificationsTable,
} from "@workspace/db";
import { eq } from "drizzle-orm";

const SKIP_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
// These prefixes are intentionally excluded from audit capture:
//   - /api/auth/*, /api/login, /api/callback, /api/logout, /api/mobile-auth/*
//     are the auth lifecycle. Their request bodies contain raw PINs,
//     OIDC codes, and session tokens that must NEVER end up in an
//     admin-visible audit row, even sanitized.
//   - /api/healthz is liveness only.
//   - /api/audit-log is the audit reader itself (always GET; this
//     guard is belt-and-suspenders).
// Mutations on every other /api/* path are recorded.
const SKIP_PATH_PREFIXES = [
  "/api/auth",
  "/api/login",
  "/api/callback",
  "/api/logout",
  "/api/healthz",
  "/api/mobile-auth",
  "/api/audit-log",
];

// Secret-bearing field names redacted from the persisted `changes` blob.
// Matched case-insensitively against the *normalized* key (lowercased,
// punctuation stripped) so snake_case / kebab-case / camelCase variants
// like `access_token`, `refresh-token`, `clientSecret`, `API_KEY`, and
// `authorizationHeader` all collapse to the same hit.
const SENSITIVE_KEY_NEEDLES = [
  "password", "passwd", "pin", "token", "secret", "apikey",
  "authorization", "credential", "privatekey", "sessionid", "cookie",
];

function isSensitiveKey(key: string): boolean {
  const norm = key.toLowerCase().replace(/[^a-z0-9]/g, "");
  for (const needle of SENSITIVE_KEY_NEEDLES) {
    if (norm.includes(needle)) return true;
  }
  return false;
}

type Snapshot = Record<string, unknown> | null;

// Per-entity row fetcher. Each entry returns the row (as a plain
// object) by numeric primary key, or null if not found. Done as a
// closed registry so audit capture stays strongly typed without
// reaching into drizzle internals via `any`. Anything not listed
// here still gets logged, just without before/after snapshots —
// `changes` falls back to the sanitized request body.
const ENTITY_FETCHERS: Record<string, (id: number) => Promise<Snapshot>> = {
  leads: async (id) => {
    const [row] = await db.select().from(leadsTable).where(eq(leadsTable.id, id)).limit(1);
    return (row as Snapshot) ?? null;
  },
  jobs: async (id) => {
    const [row] = await db.select().from(jobsTable).where(eq(jobsTable.id, id)).limit(1);
    return (row as Snapshot) ?? null;
  },
  clients: async (id) => {
    const [row] = await db.select().from(clientsTable).where(eq(clientsTable.id, id)).limit(1);
    return (row as Snapshot) ?? null;
  },
  estimates: async (id) => {
    const [row] = await db.select().from(estimatesTable).where(eq(estimatesTable.id, id)).limit(1);
    return (row as Snapshot) ?? null;
  },
  invoices: async (id) => {
    const [row] = await db.select().from(invoicesTable).where(eq(invoicesTable.id, id)).limit(1);
    return (row as Snapshot) ?? null;
  },
  materials: async (id) => {
    const [row] = await db.select().from(materialsTable).where(eq(materialsTable.id, id)).limit(1);
    return (row as Snapshot) ?? null;
  },
  schedule: async (id) => {
    const [row] = await db.select().from(scheduleTable).where(eq(scheduleTable.id, id)).limit(1);
    return (row as Snapshot) ?? null;
  },
  workers: async (id) => {
    const [row] = await db.select().from(workersTable).where(eq(workersTable.id, id)).limit(1);
    return (row as Snapshot) ?? null;
  },
  notifications: async (id) => {
    const [row] = await db.select().from(notificationsTable).where(eq(notificationsTable.id, id)).limit(1);
    return (row as Snapshot) ?? null;
  },
};

// Fields that always change but aren't interesting in a diff, plus
// large JSON blobs that would balloon the changes payload (quoteData
// alone can be hundreds of KB).
const DIFF_IGNORE = new Set([
  "updatedAt",
  "createdAt",
  "expectedUpdatedAt",
  "quoteData",
  "quotePdf",
  "documents",
  "photos",
  "lineItems",
  "items",
]);

function shouldSkip(req: Request): boolean {
  if (SKIP_METHODS.has(req.method)) return true;
  for (const p of SKIP_PATH_PREFIXES) {
    if (req.path === p || req.path.startsWith(p + "/")) return true;
  }
  return false;
}

function sanitize(value: unknown, depth = 0): unknown {
  if (value == null || depth > 4) return value;
  if (Array.isArray(value)) {
    return value.slice(0, 50).map((v) => sanitize(v, depth + 1));
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (isSensitiveKey(k)) {
        out[k] = "[redacted]";
        continue;
      }
      if (typeof v === "string" && v.length > 2000) {
        out[k] = v.slice(0, 2000) + "…";
        continue;
      }
      out[k] = sanitize(v, depth + 1);
    }
    return out;
  }
  if (typeof value === "string" && value.length > 2000) {
    return value.slice(0, 2000) + "…";
  }
  return value;
}

function parseEntity(path: string): { entity: string | null; entityId: string | null; numericId: number | null } {
  const stripped = path.replace(/^\/api\//, "").replace(/\?.*$/, "");
  if (!stripped) return { entity: null, entityId: null, numericId: null };
  const parts = stripped.split("/").filter(Boolean);
  if (parts.length === 0) return { entity: null, entityId: null, numericId: null };
  const entity = parts[0] ?? null;
  let entityId: string | null = null;
  let numericId: number | null = null;
  const second = parts[1];
  if (second) {
    if (/^\d+$/.test(second)) {
      entityId = second;
      numericId = Number(second);
    } else if (/^[0-9a-zA-Z_-]{1,64}$/.test(second) && !/^[a-z]+$/.test(second)) {
      entityId = second;
    }
  }
  return { entity, entityId, numericId };
}

function actionVerb(method: string): string {
  switch (method) {
    case "POST": return "Created";
    case "PUT":
    case "PATCH": return "Updated";
    case "DELETE": return "Deleted";
    default: return method;
  }
}

function buildSummary(method: string, entity: string | null, entityId: string | null): string {
  const verb = actionVerb(method);
  const ent = entity ? entity.replace(/-/g, " ") : "resource";
  const id = entityId ? ` ${entityId}` : "";
  return `${verb} ${ent}${id}`.trim();
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v) && !(v instanceof Date);
}

function eqShallow(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a instanceof Date && b instanceof Date) return a.getTime() === b.getTime();
  if (a == null || b == null) return false;
  if (typeof a !== typeof b) return false;
  if (typeof a === "object") {
    try { return JSON.stringify(a) === JSON.stringify(b); } catch { return false; }
  }
  return false;
}

function jsonable(v: unknown): unknown {
  if (v instanceof Date) return v.toISOString();
  if (Array.isArray(v)) return v.map(jsonable);
  if (isPlainObject(v)) {
    const out: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(v)) {
      if (isSensitiveKey(k)) { out[k] = "[redacted]"; continue; }
      out[k] = jsonable(val);
    }
    return out;
  }
  return v;
}

function diffRows(before: Snapshot, after: Snapshot): Record<string, [unknown, unknown]> {
  const out: Record<string, [unknown, unknown]> = {};
  const keys = new Set<string>([
    ...Object.keys(before ?? {}),
    ...Object.keys(after ?? {}),
  ]);
  for (const k of keys) {
    if (DIFF_IGNORE.has(k)) continue;
    const a = before?.[k];
    const b = after?.[k];
    if (eqShallow(a, b)) continue;
    if (isSensitiveKey(k)) {
      out[k] = ["[redacted]", "[redacted]"];
      continue;
    }
    out[k] = [jsonable(a), jsonable(b)];
  }
  return out;
}

async function fetchSnapshot(entity: string, id: number): Promise<Snapshot> {
  const fetcher = ENTITY_FETCHERS[entity];
  if (!fetcher) return null;
  try {
    return await fetcher(id);
  } catch {
    return null;
  }
}

interface ActorInfo {
  actorType: "admin" | "worker";
  actorId: string | null;
  actorLabel: string | null;
  actorRole: string | null;
}

async function resolveActor(req: Request): Promise<ActorInfo | null> {
  const u = req.user;
  if (!u) return null;
  const id = u.id ?? "";
  if (id.startsWith("worker:")) {
    const workerNumeric = Number(id.slice("worker:".length));
    let role: string | null = null;
    let label: string | null = null;
    if (Number.isFinite(workerNumeric)) {
      try {
        const [w] = await db
          .select({ role: workersTable.role, name: workersTable.name })
          .from(workersTable)
          .where(eq(workersTable.id, workerNumeric))
          .limit(1);
        role = w?.role ?? null;
        label = w?.name ?? null;
      } catch {
        // fall through
      }
    }
    if (!label) label = u.firstName ?? u.email ?? id;
    return { actorType: "worker", actorId: id, actorLabel: label, actorRole: role };
  }
  const labelParts: string[] = [];
  if (u.firstName) labelParts.push(u.firstName);
  if (u.lastName) labelParts.push(u.lastName);
  const label = labelParts.join(" ").trim() || u.email || id || "Admin";
  return { actorType: "admin", actorId: id || null, actorLabel: label, actorRole: "admin" };
}

// For POST creates, the URL path has no id (`POST /api/leads`), so we
// extract the created row's primary key from the response body. Most
// CRM endpoints return either `{ id, ... }` directly or a wrapped
// shape like `{ lead: { id, ... } }`. Look top-level first, then a
// few common envelope keys.
function extractIdFromResponseBody(body: unknown, entity: string | null): string | null {
  if (body == null || typeof body !== "object") return null;
  const obj = body as Record<string, unknown>;
  const direct = obj["id"];
  if (typeof direct === "number" && Number.isFinite(direct)) return String(direct);
  if (typeof direct === "string" && /^\d+$/.test(direct)) return direct;
  // Try `entity` and singularized entity (`leads` → `lead`) wrappers.
  const candidates: string[] = [];
  if (entity) {
    candidates.push(entity);
    if (entity.endsWith("s")) candidates.push(entity.slice(0, -1));
  }
  for (const key of candidates) {
    const nested = obj[key];
    if (nested && typeof nested === "object") {
      const nid = (nested as Record<string, unknown>)["id"];
      if (typeof nid === "number" && Number.isFinite(nid)) return String(nid);
      if (typeof nid === "string" && /^\d+$/.test(nid)) return nid;
    }
  }
  return null;
}

export function auditMiddleware(req: Request, res: Response, next: NextFunction) {
  if (shouldSkip(req)) {
    next();
    return;
  }

  const requestBody = (() => { try { return req.body; } catch { return undefined; } })();
  const parsed = parseEntity(req.path);
  const entity = parsed.entity;
  let entityId = parsed.entityId;
  let numericId = parsed.numericId;
  const captureSnapshots = (req.method === "PUT" || req.method === "PATCH" || req.method === "DELETE")
    && entity != null && numericId != null && ENTITY_FETCHERS[entity] != null;

  // For POST creates only, intercept res.json so we can read the
  // created row's id out of the response body. Wrapping outgoing
  // writes is cheap; we only do it on tracked-entity creates so it's
  // a no-op for everything else (including non-2xx responses, since
  // we don't change anything beyond observing the body).
  let capturedBody: unknown = undefined;
  if (req.method === "POST" && entity && ENTITY_FETCHERS[entity]) {
    const origJson = res.json.bind(res);
    res.json = ((body: unknown) => {
      capturedBody = body;
      return origJson(body);
    }) as Response["json"];
  }

  // Capture the "before" snapshot before invoking next() so it
  // deterministically reflects pre-mutation state. The pre-snapshot
  // SELECT is awaited up front; only the post-response audit insert
  // runs asynchronously inside res.finish so it never blocks the
  // user-visible response.
  const proceed = (beforeSnapshot: Snapshot) => {
    res.on("finish", () => {
      // Late-resolve entityId for POST creates from the captured body.
      if (req.method === "POST" && entityId == null && capturedBody !== undefined) {
        const extracted = extractIdFromResponseBody(capturedBody, entity);
        if (extracted) {
          entityId = extracted;
          const n = Number(extracted);
          if (Number.isFinite(n)) numericId = n;
        }
      }
      runAuditCapture(req, res, {
        requestBody,
        entity,
        entityId,
        numericId,
        captureSnapshots,
        beforeSnapshot,
      });
    });
    next();
  };

  if (captureSnapshots && entity && numericId != null) {
    fetchSnapshot(entity, numericId)
      .then((snap) => proceed(snap))
      .catch((err) => {
        console.error("[audit] before-snapshot failed:", err);
        proceed(null);
      });
    return;
  }
  proceed(null);
}

interface CaptureCtx {
  requestBody: unknown;
  entity: string | null;
  entityId: string | null;
  numericId: number | null;
  captureSnapshots: boolean;
  beforeSnapshot: Snapshot;
}

function runAuditCapture(req: Request, res: Response, ctx: CaptureCtx) {
  // Original res.finish body, factored out only so we can await
  // beforeSnapshot up front in `auditMiddleware`.
  const { requestBody, entity, entityId, numericId, captureSnapshots, beforeSnapshot } = ctx;
  const innerResFinish = () => {
    const status = res.statusCode;
    if (status < 200 || status >= 300) return;
    if (!req.user) return;
    // Route handlers that write their own, more descriptive audit entry
    // (e.g. the tax-form upload/replace/remove endpoints) set
    // `res.locals.skipAudit = true` so we don't double-log the action.
    if ((res.locals as { skipAudit?: boolean } | undefined)?.skipAudit) return;

    void (async () => {
      try {
        const companyId = req.user?.companyId;
        if (typeof companyId !== "number") return;

        const actor = await resolveActor(req);
        if (!actor) return;

        const summary = buildSummary(req.method, entity, entityId);

        // Build the `changes` payload. For tracked entities on
        // update/delete we use the pre-handler snapshot as `before`
        // and re-fetch post-handler for `after`; otherwise we store
        // the sanitized request body (creates) or null (delete on an
        // untracked entity).
        let changes: unknown;
        if (captureSnapshots && entity && numericId != null) {
          if (req.method === "DELETE") {
            changes = { before: jsonable(beforeSnapshot), after: null, diff: diffRows(beforeSnapshot, null) };
          } else {
            const after = await fetchSnapshot(entity, numericId);
            changes = { before: jsonable(beforeSnapshot), after: jsonable(after), diff: diffRows(beforeSnapshot, after) };
          }
        } else if (req.method === "DELETE") {
          changes = null;
        } else {
          changes = sanitize(requestBody) ?? null;
        }

        const ip = (req.ip || (req.headers["x-forwarded-for"] as string | undefined)?.split(",")[0]?.trim() || null);
        const ua = (req.headers["user-agent"] as string | undefined) ?? null;

        await db.insert(auditLogTable).values({
          companyId,
          actorType: actor.actorType,
          actorId: actor.actorId,
          actorLabel: actor.actorLabel,
          actorRole: actor.actorRole,
          method: req.method,
          path: req.path,
          entity: entity,
          entityId: entityId,
          summary,
          changes: (changes as object | null) ?? null,
          statusCode: status,
          ipAddress: ip,
          userAgent: ua,
        });
      } catch (err) {
        // Audit failures must never break the request.
        console.error("[audit] failed to record log:", err);
      }
    })();
  };
  innerResFinish();
}
