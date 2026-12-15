import { z } from "zod";

// Wire-format schema for the optimistic-concurrency `expectedUpdatedAt`
// token. Every mutation endpoint that protects against the "modified by
// someone else" race accepts the parent row's last-known `updatedAt` as an
// ISO-8601 string (or, for query-string endpoints, the same string in the
// query). This schema parses that wire shape into a real `Date` and emits
// the "expectedUpdatedAt is required" / "Invalid expectedUpdatedAt" 400
// messages the existing test suite asserts on.
//
// orval's `useDates: true` knob makes the codegen render every
// `format: date-time` field as `zod.date()`, which is wrong for this
// particular field because the value never arrives as a `Date` over JSON,
// query strings, or multipart form fields. Instead of opting the entire
// codegen out of `useDates`, we patch the generated `api.ts` after orval
// runs (see `lib/api-spec/scripts/inject-expected-updated-at.mjs`) and
// substitute this schema for every `expectedUpdatedAt: zod.date()`. The
// patched generated schemas now describe the wire format faithfully and
// route handlers can validate the body in a single pass.
export const expectedUpdatedAtZ = z.unknown().transform((val, ctx) => {
  if (typeof val !== "string" || val.length === 0) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: "expectedUpdatedAt is required",
    });
    return z.NEVER;
  }
  const date = new Date(val);
  if (Number.isNaN(date.getTime())) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: "Invalid expectedUpdatedAt",
    });
    return z.NEVER;
  }
  return date;
});
