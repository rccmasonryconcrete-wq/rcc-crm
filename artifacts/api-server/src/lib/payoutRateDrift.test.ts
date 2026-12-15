import { describe, it, expect } from "vitest";
import { readFileSync, existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { WORKER_PAYOUT_RATE } from "@workspace/api-zod";

// Cross-boundary guard: the contractor payout rate lives in exactly one place
// (`lib/api-zod/src/payout-constants.ts` -> WORKER_PAYOUT_RATE) and is imported
// by both the API server and the frontend. This test fails if a future
// contributor re-hardcodes the raw rate literal (e.g. `* 0.61`) in any payout
// computation surface, or stops referencing the shared constant/helper — either
// of which would let the on-screen suggestion drift from the server-computed
// `payout_due`.

// Walk up from this file to the monorepo root (the dir holding
// pnpm-workspace.yaml) so the file paths below resolve no matter where vitest
// is invoked from.
function findRepoRoot(): string {
  let dir = dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 10; i++) {
    if (existsSync(join(dir, "pnpm-workspace.yaml"))) return dir;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  throw new Error("Could not locate monorepo root (pnpm-workspace.yaml)");
}

const REPO_ROOT = findRepoRoot();

// Strip comments and string/template literals so the rate mentioned in a
// doc-comment ("payout = base * 0.61") or a label string never counts as a live
// hardcoded literal — only actual executable code is inspected.
function stripCommentsAndStrings(src: string): string {
  let out = "";
  let i = 0;
  const n = src.length;
  while (i < n) {
    const c = src[i];
    const next = src[i + 1];
    // Line comment
    if (c === "/" && next === "/") {
      i += 2;
      while (i < n && src[i] !== "\n") i++;
      continue;
    }
    // Block comment
    if (c === "/" && next === "*") {
      i += 2;
      while (i < n && !(src[i] === "*" && src[i + 1] === "/")) i++;
      i += 2;
      continue;
    }
    // String / template literals
    if (c === '"' || c === "'" || c === "`") {
      const quote = c;
      i++;
      while (i < n) {
        if (src[i] === "\\") {
          i += 2;
          continue;
        }
        if (src[i] === quote) {
          i++;
          break;
        }
        i++;
      }
      out += " ";
      continue;
    }
    out += c;
    i++;
  }
  return out;
}

function readSurface(relPath: string): string {
  const full = resolve(REPO_ROOT, relPath);
  expect(existsSync(full), `expected payout surface to exist: ${relPath}`).toBe(
    true,
  );
  return readFileSync(full, "utf8");
}

// The raw rate as it would appear if someone re-hardcoded it, e.g. `0.61`.
const RATE_LITERAL = String(WORKER_PAYOUT_RATE);
// Matches the bare numeric literal not glued to other digits/identifiers,
// so `0.61` is caught but `10.612` or `v0.61x` are not.
const rateLiteralRe = new RegExp(
  `(?<![\\w.])${RATE_LITERAL.replace(".", "\\.")}(?![\\w.])`,
);

// Every file that computes or surfaces the contractor payout. Each must source
// the rate from the shared constant via one of these tokens.
const SHARED_TOKENS = ["WORKER_PAYOUT_RATE", "suggestedWorkerPayout"];

const PAYOUT_SURFACES = [
  // --- server ---
  "artifacts/api-server/src/routes/documents.ts",
  "artifacts/api-server/src/lib/payout.ts",
  // --- frontend ---
  "artifacts/masonry-crm/src/lib/payout.ts",
  "artifacts/masonry-crm/src/pages/view-quote.tsx",
  "artifacts/masonry-crm/src/pages/payroll-tab.tsx",
  "artifacts/masonry-crm/src/pages/job-folder.tsx",
  "artifacts/masonry-crm/src/pages/invoice-folder.tsx",
];

describe("payout rate drift guard (cross-boundary)", () => {
  it("declares the rate in exactly one shared place (@workspace/payout)", () => {
    const constSrc = readSurface("lib/payout/src/index.ts");
    expect(constSrc).toMatch(/export const WORKER_PAYOUT_RATE\s*=/);
    // Sanity: the imported value is a usable positive rate.
    expect(typeof WORKER_PAYOUT_RATE).toBe("number");
    expect(WORKER_PAYOUT_RATE).toBeGreaterThan(0);
  });

  it("re-exports the rate from @workspace/payout in both helpers and api-zod", () => {
    // The per-artifact helpers and the api-zod re-export must all source the
    // rate from the single canonical lib rather than re-declaring it.
    const reexportRe =
      /export\s*\{[^}]*WORKER_PAYOUT_RATE[^}]*\}\s*from\s*["']@workspace\/payout["']/;
    for (const rel of [
      "artifacts/api-server/src/lib/payout.ts",
      "artifacts/masonry-crm/src/lib/payout.ts",
      "lib/api-zod/src/payout-constants.ts",
    ]) {
      const src = readSurface(rel);
      expect(
        src,
        `${rel} must re-export WORKER_PAYOUT_RATE from @workspace/payout`,
      ).toMatch(reexportRe);
    }
  });

  for (const rel of PAYOUT_SURFACES) {
    describe(rel, () => {
      it("does not re-hardcode the raw payout-rate literal", () => {
        const code = stripCommentsAndStrings(readSurface(rel));
        expect(
          rateLiteralRe.test(code),
          `${rel} contains a hardcoded payout-rate literal (${RATE_LITERAL}). ` +
            `Use the shared WORKER_PAYOUT_RATE / suggestedWorkerPayout instead.`,
        ).toBe(false);
      });

      it("references the shared rate constant or helper", () => {
        const code = stripCommentsAndStrings(readSurface(rel));
        const usesShared = SHARED_TOKENS.some((tok) => code.includes(tok));
        expect(
          usesShared,
          `${rel} must source the payout rate from the shared ` +
            `WORKER_PAYOUT_RATE (or via suggestedWorkerPayout).`,
        ).toBe(true);
      });
    });
  }
});
