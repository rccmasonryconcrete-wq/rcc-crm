import { readFileSync, existsSync } from "fs";
import { dirname, resolve } from "path";
import { fileURLToPath } from "url";

export interface CompanySeed {
  name: string;
  adminPin: string;
}

const SEED_FILENAME = "companies.seed.json";

function getModuleDir(): string {
  try {
    return dirname(fileURLToPath(import.meta.url));
  } catch {
    return process.cwd();
  }
}

function findSeedFile(): string | null {
  const moduleDir = getModuleDir();
  const candidates = [
    // dev: src/lib/companySeed.ts -> artifacts/api-server/companies.seed.json
    resolve(moduleDir, "../..", SEED_FILENAME),
    // bundled: artifacts/api-server/dist/index.cjs -> artifacts/api-server/companies.seed.json
    resolve(moduleDir, "..", SEED_FILENAME),
    // cwd = workspace root
    resolve(process.cwd(), "artifacts/api-server", SEED_FILENAME),
    // cwd = api-server dir
    resolve(process.cwd(), SEED_FILENAME),
  ];
  for (const path of candidates) {
    if (existsSync(path)) return path;
  }
  return null;
}

function isValidSeedRow(row: unknown): row is CompanySeed {
  if (!row || typeof row !== "object") return false;
  const r = row as Record<string, unknown>;
  return (
    typeof r["name"] === "string" &&
    r["name"].length > 0 &&
    typeof r["adminPin"] === "string" &&
    r["adminPin"].length > 0
  );
}

function parseSeedJson(raw: string, source: string): CompanySeed[] {
  const parsed = JSON.parse(raw);
  if (!Array.isArray(parsed)) {
    throw new Error(`[Seed] Company seed ${source} is not a JSON array`);
  }
  const result: CompanySeed[] = [];
  for (let i = 0; i < parsed.length; i++) {
    const row = parsed[i];
    if (!isValidSeedRow(row)) {
      throw new Error(
        `[Seed] Company seed ${source} row ${i} is missing required fields (name, adminPin)`,
      );
    }
    // Strip any legacy fields (e.g. employeePin) so the inserted row only
    // has columns the current schema knows about.
    result.push({ name: row.name, adminPin: row.adminPin });
  }
  return result;
}

export function loadCompanySeed(): CompanySeed[] | null {
  const envRaw = process.env["COMPANY_SEED_JSON"];
  if (envRaw && envRaw.trim().length > 0) {
    return parseSeedJson(envRaw, "env COMPANY_SEED_JSON");
  }
  const path = findSeedFile();
  if (!path) return null;
  return parseSeedJson(readFileSync(path, "utf-8"), `file ${path}`);
}
