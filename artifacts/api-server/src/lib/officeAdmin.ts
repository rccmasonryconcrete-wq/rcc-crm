import type { NextFunction, Request, Response } from "express";

// Office admins only: not foreman/PM worker tokens. Attach per route or to a
// router's own path, never bare `router.use()` (see adminGateScope.test.ts).
export function requireOfficeAdmin(req: Request, res: Response, next: NextFunction) {
  if (!req.user?.companyId) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }
  if (req.user.isWorkerToken) {
    res.status(403).json({ error: "Only an office admin can do this." });
    return;
  }
  next();
}
