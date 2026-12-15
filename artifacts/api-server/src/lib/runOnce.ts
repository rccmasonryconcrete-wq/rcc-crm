import { db, startupMigrationsTable } from "@workspace/db";
import { eq, sql } from "drizzle-orm";

export async function ensureStartupMigrationsTable(): Promise<void> {
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS startup_migrations (
      name text PRIMARY KEY,
      ran_at timestamptz NOT NULL DEFAULT now()
    )
  `);
}

export async function runOnce(name: string, fn: () => Promise<unknown>): Promise<void> {
  const [existing] = await db
    .select({ name: startupMigrationsTable.name })
    .from(startupMigrationsTable)
    .where(eq(startupMigrationsTable.name, name))
    .limit(1);
  if (existing) {
    console.debug(`[Startup] Skipping migration "${name}" (already ran)`);
    return;
  }

  try {
    await fn();
  } catch (err) {
    console.error(`[Startup] Migration "${name}" failed:`, err);
    throw err;
  }

  await db
    .insert(startupMigrationsTable)
    .values({ name })
    .onConflictDoNothing({ target: startupMigrationsTable.name });
}
