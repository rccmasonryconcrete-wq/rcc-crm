import { describe, it, expect } from "vitest";
import { customerTermsMigrationSql } from "./customerTermsMigration";

describe("customer terms migration", () => {
  it("installs immutable server-owned snapshots and backfills without changing timestamps", () => {
    const ddl = customerTermsMigrationSql();
    expect(ddl).toContain("BEFORE INSERT OR UPDATE ON estimates");
    expect(ddl).toContain("NEW.customer_terms := OLD.customer_terms");
    expect(ddl).toContain("NEW.customer_terms := NULL");
    expect(ddl).toContain("NEW.status <> 'draft'");
    expect(ddl).toContain("quote_notes->>'clientSignature'");
    expect(ddl).toContain("EXCEPTION WHEN invalid_text_representation");
    expect(ddl).toContain("UPDATE estimates SET customer_terms = NULL WHERE customer_terms IS NULL");
    expect(ddl).not.toContain("SET updated_at");
    expect(ddl).toContain('"spanish"');
  });
});
