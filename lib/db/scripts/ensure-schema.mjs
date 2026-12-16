// First-deploy database setup for Render (preDeployCommand).
//
// If the database is empty (no `companies` table), create every table with
// `drizzle-kit push`. If tables already exist, do NOTHING: later schema
// changes must be applied deliberately, because `push` would silently drop
// any column that was removed from the schema files, along with its data.
import pg from "pg";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";

const url = process.env.DATABASE_URL;
if (!url) {
  console.error("[ensure-schema] DATABASE_URL is not set.");
  process.exit(1);
}

const client = new pg.Client({ connectionString: url });
await client.connect(); // throws (and fails the deploy) if the DB is unreachable
const { rows } = await client.query("select to_regclass('public.companies') as t");
await client.end();

if (rows[0]?.t) {
  console.log("[ensure-schema] Tables already exist; nothing to do.");
  process.exit(0);
}

console.log("[ensure-schema] Empty database; creating tables...");
const dbDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const drizzleKit = path.join(dbDir, "node_modules", ".bin", "drizzle-kit");
const result = spawnSync(drizzleKit, ["push", "--force", "--config", "./drizzle.config.ts"], {
  cwd: dbDir,
  stdio: "inherit",
  env: process.env,
});
if (result.status !== 0) process.exit(result.status ?? 1);

// drizzle-kit can exit 0 even when it fails to connect, so confirm.
const check = new pg.Client({ connectionString: url });
await check.connect();
const after = await check.query("select to_regclass('public.companies') as t");
await check.end();
if (!after.rows[0]?.t) {
  console.error("[ensure-schema] Table creation did not complete.");
  process.exit(1);
}
console.log("[ensure-schema] Tables created.");
