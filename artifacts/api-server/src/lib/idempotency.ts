import type { Request } from "express";

// Read an `Idempotency-Key` HTTP header off the incoming request and
// validate its shape. We use the same key on POST /clients, POST
// /estimates and POST /leads/from-quote — the frontend generates a UUID
// once per create-quote form session and replays it on every fetch in
// the chain, so a double-click / network retry resolves to the existing
// row instead of creating a fresh duplicate.
//
// Keys are kept conservative: 8-200 chars, ASCII printable, and the
// header name is matched case-insensitively (Express normalises header
// names to lower case on `req.headers`). An invalid or missing header
// returns null so the caller can decide whether to require it.
const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9_\-:.]{8,200}$/;

export function readIdempotencyKey(req: Request): string | null {
  const raw = req.headers["idempotency-key"];
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (!IDEMPOTENCY_KEY_RE.test(trimmed)) return null;
  return trimmed;
}

// Recognises a unique-constraint violation (SQLSTATE 23505) coming from
// any of the partial idempotency_key indexes created by
// applyAddIdempotencyKeys (clients/estimates/leads). When a concurrent
// retry races the original insert, the loser hits this and the caller
// re-selects the winning row instead of returning 500.
export function isIdempotencyKeyConflict(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as {
    code?: string;
    constraint?: string;
    constraint_name?: string;
    cause?: unknown;
    message?: string;
  };
  if (e.code === "23505") {
    const name = e.constraint || e.constraint_name || "";
    if (name.includes("idempotency_key")) return true;
    if (typeof e.message === "string" && e.message.includes("idempotency_key")) {
      return true;
    }
    return false;
  }
  if (e.cause && e.cause !== err) return isIdempotencyKeyConflict(e.cause);
  return false;
}
