import type { Request, Response, NextFunction } from "express";

/**
 * Terminal /api middleware: unknown API routes must return JSON, never
 * Express's HTML 404 page — clients unconditionally parse API responses
 * as JSON (Safari surfaces HTML bodies as "The string did not match the
 * expected pattern").
 */
export function apiNotFoundHandler(_req: Request, res: Response): void {
  res.status(404).json({ error: "Not found" });
}

/**
 * Final safety net: any unhandled route error (Express 5 forwards async
 * throws here automatically) is logged and returned as JSON with the right
 * status, instead of Express's default HTML error page. 5xx bodies never
 * leak internal error messages.
 */
export function apiErrorHandler(err: unknown, req: Request, res: Response, _next: NextFunction): void {
  const rawStatus =
    typeof err === "object" && err !== null && ("status" in err || "statusCode" in err)
      ? Number(
          (err as { status?: unknown }).status ??
            (err as { statusCode?: unknown }).statusCode,
        )
      : 500;
  const status = Number.isInteger(rawStatus) && rawStatus >= 400 && rawStatus <= 599 ? rawStatus : 500;
  console.error(`[api] Unhandled error on ${req.method} ${req.path}:`, err);
  if (res.headersSent) return;
  const message =
    status < 500 && err instanceof Error && err.message ? err.message : "Internal server error";
  res.status(status).json({ error: message });
}
