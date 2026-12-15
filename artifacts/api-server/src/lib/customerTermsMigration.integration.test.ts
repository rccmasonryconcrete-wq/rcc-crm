import { describe, it, expect } from "vitest";
import { pool } from "@workspace/db";
import { CUSTOMER_LEGAL_TERMS_EN } from "@workspace/customer-terms";
import { customerTermsMigrationSql } from "./customerTermsMigration";

// Opt-in: all objects live in pg_temp and the transaction is rolled back.
describe.skipIf(process.env.TEST_CUSTOMER_TERMS_DB !== "1")("retained terms in PostgreSQL", () => {
  it("freezes on publish or either signing path, ignores overwrites, and preserves legacy rows", async () => {
    const client = await pool.connect();
    const policies = CUSTOMER_LEGAL_TERMS_EN as unknown as string[];
    const original = policies[0];
    try {
      await client.query("BEGIN");
      await client.query("SET LOCAL search_path TO pg_temp");
      // PostgreSQL does not resolve unqualified function names in pg_temp.
      const migrate = () => client.query(customerTermsMigrationSql().replaceAll(
        "retain_estimate_customer_terms()", "pg_temp.retain_estimate_customer_terms()",
      ));
      await client.query(`
        CREATE TEMP TABLE companies (id int PRIMARY KEY, name text);
        CREATE TEMP TABLE estimates (
          id int PRIMARY KEY, company_id int, status text, notes text,
          updated_at timestamp DEFAULT '2026-01-01'
        );
        INSERT INTO companies VALUES (1, 'RCC Masonry'), (2, 'Other Contractor');
        INSERT INTO estimates(id,company_id,status,notes) VALUES
          (1,1,'published','plain legacy notes'),
          (2,2,'draft','{"_quoteData":true,"clientSignature":"old-signature"}'),
          (3,2,'draft','{"_quoteData":true}'),
          (4,2,'draft',NULL);
      `);
      await migrate();
      const read = async (id: number) => (await client.query("SELECT * FROM estimates WHERE id=$1", [id])).rows[0];
      expect((await read(1)).customer_terms.companyName).toBe("RCC");
      expect((await read(2)).customer_terms.companyName).toBe("Other Contractor");
      expect((await read(3)).customer_terms).toBeNull();
      const retained = (await read(1)).customer_terms;
      policies[0] = "Future policy must not replace a published agreement.";
      await migrate();
      expect((await read(1)).customer_terms).toEqual(retained);
      await client.query("UPDATE estimates SET status='draft',notes=NULL,customer_terms='{}' WHERE id=1");
      expect((await read(1)).customer_terms).toEqual(retained);
      await client.query("UPDATE estimates SET status='published' WHERE id=3");
      expect((await read(3)).customer_terms.legal[0]).toBe(policies[0]);
      await client.query(`UPDATE estimates SET notes='{"clientSignature":"in-app-signature"}' WHERE id=4`);
      expect((await read(4)).customer_terms.legal[0]).toBe(policies[0]);
      await client.query(`INSERT INTO estimates(id,company_id,status,notes,customer_terms)
        VALUES (5,2,'published',NULL,'{"forged":true}'),(6,2,'draft',NULL,'{"forged":true}')`);
      expect((await read(5)).customer_terms.legal[0]).toBe(policies[0]);
      expect((await read(6)).customer_terms).toBeNull();
      expect((await read(1)).updated_at.toISOString()).toBe("2026-01-01T00:00:00.000Z");
    } finally {
      policies[0] = original;
      await client.query("ROLLBACK");
      client.release();
    }
  });
});
