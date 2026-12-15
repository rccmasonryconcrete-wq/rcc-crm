import { z } from "zod";

// Shared request schema for `POST /jobs/{jobId}/deposits`.
//
// The deposit body has three wire-format rules that orval's OpenAPI→zod
// codegen cannot express on its own — a numeric `amount` that may arrive as
// a JSON number *or* a numeric string, a `receivedDate` that must be a real
// `YYYY-MM-DD` calendar date (a bare `pattern` regex would happily accept
// `2026-13-40`), and an optional `note` that is normalized so blank/whitespace
// values collapse to `null`. Rather than re-introduce hand-rolled `if` checks
// in the route handler, we centralize them here in the shared schema package
// (the same place `expectedUpdatedAtZ` lives) so the route can validate the
// body in a single `validateBody` pass and the error envelope stays consistent
// with every other mutation endpoint.
export const CreateJobDepositBody = z.object({
  amount: z.unknown().transform((val, ctx) => {
    const amountNum = typeof val === "number" ? val : Number(val);
    if (!Number.isFinite(amountNum) || amountNum <= 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Amount must be greater than 0",
      });
      return z.NEVER;
    }
    return amountNum;
  }),
  receivedDate: z.unknown().transform((val, ctx) => {
    const dateStr = typeof val === "string" ? val.trim() : "";
    if (!dateStr) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Received date is required",
      });
      return z.NEVER;
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr) || Number.isNaN(Date.parse(dateStr))) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Received date must be a valid YYYY-MM-DD date",
      });
      return z.NEVER;
    }
    return dateStr;
  }),
  note: z
    .unknown()
    .transform((val) =>
      typeof val === "string" && val.trim().length > 0 ? val.trim() : null,
    ),
});

export type CreateJobDepositBody = z.infer<typeof CreateJobDepositBody>;
