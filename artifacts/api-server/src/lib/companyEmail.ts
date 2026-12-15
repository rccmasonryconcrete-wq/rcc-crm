import { db, companiesTable } from "@workspace/db";
import { eq } from "drizzle-orm";

export interface CompanyEmailIdentity {
  email: string | null;
  displayName: string | null;
}

const cache = new Map<number, { value: CompanyEmailIdentity; expires: number }>();
const TTL_MS = 60_000;

export async function getCompanyEmailIdentity(companyId: number | null | undefined): Promise<CompanyEmailIdentity> {
  if (!companyId) return { email: null, displayName: null };
  const now = Date.now();
  const hit = cache.get(companyId);
  if (hit && hit.expires > now) return hit.value;

  const [row] = await db
    .select({
      email: companiesTable.email,
      displayName: companiesTable.emailDisplayName,
      name: companiesTable.name,
    })
    .from(companiesTable)
    .where(eq(companiesTable.id, companyId));

  const value: CompanyEmailIdentity = {
    email: row?.email ?? null,
    displayName: row?.displayName ?? row?.name ?? null,
  };
  cache.set(companyId, { value, expires: now + TTL_MS });
  return value;
}

export function invalidateCompanyEmailIdentity(companyId: number) {
  cache.delete(companyId);
}
