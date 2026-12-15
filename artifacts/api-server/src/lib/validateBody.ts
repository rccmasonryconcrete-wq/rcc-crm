import type { Request, Response } from "express";
import type { ZodTypeAny, infer as ZodInfer } from "zod";

// Validate `req.body` against a Zod schema. On success, returns the parsed
// value (with unknown fields stripped and defaults applied). On failure,
// sends a 400 with a clear error message and returns `null`. Callers should
// `if (!parsed) return;` immediately after invoking this helper.
//
// Centralizing the failure response keeps the error envelope (`{ error }`)
// consistent across every mutation endpoint and makes bad-input bugs surface
// at the route boundary instead of as opaque database errors deeper in.
export function validateBody<S extends ZodTypeAny>(
  req: Request,
  res: Response,
  schema: S,
): ZodInfer<S> | null {
  const result = schema.safeParse(req.body);
  if (!result.success) {
    const issues = result.error.issues
      .map((i) => {
        const path = i.path.length > 0 ? i.path.join(".") : "(root)";
        return `${path}: ${i.message}`;
      })
      .join("; ");
    res.status(400).json({ error: `Invalid request body: ${issues}` });
    return null;
  }
  return result.data;
}
