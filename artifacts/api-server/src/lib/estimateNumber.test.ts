import { describe, it, expect } from "vitest";
import { isEstimateNumberConflict } from "./estimateNumber";

describe("isEstimateNumberConflict", () => {
  it("returns true for a Postgres unique_violation on the estimates constraint", () => {
    const err = {
      code: "23505",
      constraint: "estimates_company_estimate_number_unique",
      message: 'duplicate key value violates unique constraint "estimates_company_estimate_number_unique"',
    };
    expect(isEstimateNumberConflict(err)).toBe(true);
  });

  it("returns true when only the message references the constraint", () => {
    const err = {
      code: "23505",
      message: 'duplicate key value violates unique constraint "estimates_company_estimate_number_unique"',
    };
    expect(isEstimateNumberConflict(err)).toBe(true);
  });

  it("returns true for any 23505 with `estimate_number` in the constraint name", () => {
    const err = {
      code: "23505",
      constraint: "some_estimate_number_idx",
      message: "duplicate key",
    };
    expect(isEstimateNumberConflict(err)).toBe(true);
  });

  it("returns false for a 23505 on a different constraint", () => {
    const err = {
      code: "23505",
      constraint: "clients_email_unique",
      message: "duplicate key",
    };
    expect(isEstimateNumberConflict(err)).toBe(false);
  });

  it("returns false for a non-unique-violation Postgres error", () => {
    const err = {
      code: "23503",
      constraint: "estimates_company_id_companies_id_fk",
      message: "foreign key violation",
    };
    expect(isEstimateNumberConflict(err)).toBe(false);
  });

  it("unwraps a `cause` chain so wrapped driver errors still match", () => {
    const inner = {
      code: "23505",
      constraint: "estimates_company_estimate_number_unique",
      message: "duplicate key",
    };
    const wrapped = new Error("Insert failed");
    (wrapped as unknown as { cause: unknown }).cause = inner;
    expect(isEstimateNumberConflict(wrapped)).toBe(true);
  });

  it("returns false for null / undefined / non-objects", () => {
    expect(isEstimateNumberConflict(null)).toBe(false);
    expect(isEstimateNumberConflict(undefined)).toBe(false);
    expect(isEstimateNumberConflict("nope")).toBe(false);
    expect(isEstimateNumberConflict(42)).toBe(false);
  });
});
