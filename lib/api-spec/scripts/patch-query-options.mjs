#!/usr/bin/env node
// Post-process orval's react-query output so each query hook's `query` option
// is optional-friendly. orval types it as the full `UseQueryOptions<...>`,
// which in @tanstack/react-query v5 makes `queryKey` a REQUIRED property — yet
// the generated hooks already default it at runtime
// (`queryOptions?.queryKey ?? getXQueryKey()`). Without this patch, callers
// that pass `{ enabled, staleTime, ... }` (the common case) fail to compile
// because they don't supply a `queryKey`. Wrapping the option type in
// `Partial<>` makes `queryKey` optional, matching the runtime behaviour.
//
// Running this as a post-step (rather than overriding orval templates) keeps
// the rest of the generated output untouched. The regex only matches the
// `query?:` field (not `mutation?: UseMutationOptions<...>`), and is
// idempotent: after patching, the field reads `query?: Partial<UseQueryOptions`
// which no longer matches the pattern.
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const repoRoot = path.resolve(__dirname, "..", "..", "..");
const apiClientReactApiTs = path.resolve(
  repoRoot,
  "lib",
  "api-client-react",
  "src",
  "generated",
  "api.ts",
);

// Matches `query?: UseQueryOptions<...>;`. The inner `[\s\S]*?` is non-greedy
// and stops at the first `>;`; the generic args only contain nested closes of
// the form `>>,` / `>,`, never `>;`, so the match always spans the full type.
const QUERY_OPTIONS_PATTERN = /query\?: UseQueryOptions<([\s\S]*?)>;/g;

function patchQueryOptions() {
  const original = readFileSync(apiClientReactApiTs, "utf8");

  const matchCount = (original.match(QUERY_OPTIONS_PATTERN) ?? []).length;
  if (matchCount === 0) {
    console.log(
      "[patch-query-options] no `query?: UseQueryOptions<>` occurrences found, nothing to patch",
    );
    return;
  }

  const next = original.replace(
    QUERY_OPTIONS_PATTERN,
    "query?: Partial<UseQueryOptions<$1>>;",
  );

  writeFileSync(apiClientReactApiTs, next);
  const rel = path.relative(repoRoot, apiClientReactApiTs);
  console.log(
    `[patch-query-options] patched ${rel} (${matchCount} occurrence${
      matchCount === 1 ? "" : "s"
    })`,
  );
}

patchQueryOptions();
