import { db } from "@workspace/db";
import { sql } from "drizzle-orm";
import { snapshotCustomerTerms } from "@workspace/customer-terms";

/**
 * Install before serving requests. The trigger covers every writer (including
 * public signatures, status-only publication, backfills and stale editor saves).
 * Existing snapshots are immutable even if a signed quote is returned to draft.
 * Replacing the function updates policy for future publications only.
 */
export function customerTermsMigrationSql(): string {
  const policy = JSON.stringify(snapshotCustomerTerms(""));
  // Dollar quoting keeps policy punctuation out of SQL syntax. Guard the delimiter
  // rather than interpolating administrator/user-controlled text into the function.
  if (policy.includes("$policy$")) throw new Error("Invalid policy delimiter");
  return `
    ALTER TABLE estimates ADD COLUMN IF NOT EXISTS customer_terms jsonb;
    CREATE OR REPLACE FUNCTION retain_estimate_customer_terms() RETURNS trigger AS $fn$
    DECLARE
      quote_notes jsonb;
      brand text;
    BEGIN
      IF TG_OP = 'UPDATE' AND OLD.customer_terms IS NOT NULL THEN
        NEW.customer_terms := OLD.customer_terms;
        RETURN NEW;
      END IF;
      -- Never trust snapshots submitted by a caller.
      NEW.customer_terms := NULL;
      BEGIN
        quote_notes := NEW.notes::jsonb;
      EXCEPTION WHEN invalid_text_representation THEN
        quote_notes := NULL;
      END;
      IF NEW.status <> 'draft'
         OR coalesce(quote_notes->>'clientSignature', '') <> '' THEN
        SELECT CASE WHEN trim(name) ~* '^rcc\\y' THEN 'RCC'
                    ELSE coalesce(nullif(trim(name), ''), 'RCC Masonry & Concrete') END
          INTO brand FROM companies WHERE id = NEW.company_id;
        NEW.customer_terms := jsonb_set($policy$${policy}$policy$::jsonb,
          '{companyName}', to_jsonb(coalesce(brand, 'RCC')));
      END IF;
      RETURN NEW;
    END;
    $fn$ LANGUAGE plpgsql;
    CREATE OR REPLACE TRIGGER retain_estimate_customer_terms
      BEFORE INSERT OR UPDATE ON estimates
      FOR EACH ROW EXECUTE FUNCTION retain_estimate_customer_terms();
    -- No updated_at change: preserve optimistic locks and reminder timing.
    -- Touch drafts too so historical in-app signatures are detected safely.
    UPDATE estimates SET customer_terms = NULL WHERE customer_terms IS NULL;
  `;
}

export async function ensureCustomerTermsSnapshot(): Promise<void> {
  await db.execute(sql.raw(customerTermsMigrationSql()));
}
