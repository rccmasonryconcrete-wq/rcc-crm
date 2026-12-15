#!/usr/bin/env node
// Post-process orval's zod output to make every `expectedUpdatedAt` field
// describe the actual wire format (ISO-8601 string) instead of the
// `useDates: true` default of `zod.date()`. We swap in
// `expectedUpdatedAtZ` from `lib/api-zod/src/expectedUpdatedAt.ts`, which
// parses the string into a Date and emits the "expectedUpdatedAt is
// required" / "Invalid expectedUpdatedAt" 400 messages the existing test
// suite asserts on. Running as a post-step (rather than turning off
// `useDates` globally) keeps every other date-typed field unchanged.
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const repoRoot = path.resolve(__dirname, "..", "..", "..");
const apiZodApiTs = path.resolve(
  repoRoot,
  "lib",
  "api-zod",
  "src",
  "generated",
  "api.ts",
);

const IMPORT_LINE =
  'import { expectedUpdatedAtZ } from "../expectedUpdatedAt";';

// Match `expectedUpdatedAt: zod` followed by optional whitespace/newlines
// and `.date()`. The `.describe(...)` chain (when present) stays attached
// to the substituted schema, which is fine because `expectedUpdatedAtZ`
// is itself a Zod schema and `.describe()` returns a new schema.
const EXPECTED_UPDATED_AT_PATTERN =
  /expectedUpdatedAt:\s*zod\s*\n?\s*\.date\(\)/g;

function patchExpectedUpdatedAt() {
  const original = readFileSync(apiZodApiTs, "utf8");

  // Count every `expectedUpdatedAt:` field in the generated zod barrel
  // up-front. We later assert that the regex replacement covers exactly
  // this many occurrences — otherwise an orval formatting change would
  // silently leave some fields as `zod.date()` and route handlers would
  // reject ISO-string payloads at runtime.
  const expectedFieldCount = (original.match(/expectedUpdatedAt\s*:/g) ?? [])
    .length;

  let next = original;
  if (!next.includes(IMPORT_LINE)) {
    // Insert the import directly after the existing `import * as zod from "zod";`.
    next = next.replace(
      /(import \* as zod from "zod";)/,
      `$1\n${IMPORT_LINE}`,
    );
  }

  let replaceCount = 0;
  next = next.replace(EXPECTED_UPDATED_AT_PATTERN, () => {
    replaceCount += 1;
    return "expectedUpdatedAt: expectedUpdatedAtZ";
  });

  if (expectedFieldCount === 0) {
    // Spec genuinely doesn't reference the field (e.g. all such routes
    // were removed). Skip the write so the file's mtime stays stable.
    console.log(
      "[inject-expected-updated-at] no expectedUpdatedAt fields in spec, nothing to patch",
    );
    return;
  }

  if (replaceCount !== expectedFieldCount) {
    // The regex couldn't match every occurrence — typically because
    // orval changed its output formatting. Fail loudly so CI catches
    // the breakage instead of shipping silently-broken validation.
    throw new Error(
      `[inject-expected-updated-at] expected to replace ${expectedFieldCount} ` +
        `occurrence(s) of \`expectedUpdatedAt: zod.date()\` in ` +
        `${path.relative(repoRoot, apiZodApiTs)}, but only replaced ${replaceCount}. ` +
        `The orval output format may have changed — update ` +
        `EXPECTED_UPDATED_AT_PATTERN in this script.`,
    );
  }

  writeFileSync(apiZodApiTs, next);
  const rel = path.relative(repoRoot, apiZodApiTs);
  console.log(
    `[inject-expected-updated-at] patched ${rel} (${replaceCount} occurrence${
      replaceCount === 1 ? "" : "s"
    })`,
  );
}

patchExpectedUpdatedAt();
