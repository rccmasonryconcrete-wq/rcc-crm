import { describe, it, expect } from "vitest";
import { parseExpectedUpdatedAt } from "./rowConcurrency";

describe("parseExpectedUpdatedAt", () => {
  it("accepts a valid ISO-8601 timestamp string and returns the parsed Date", () => {
    const iso = "2026-04-26T12:34:56.789Z";
    const result = parseExpectedUpdatedAt(iso);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.date).toBeInstanceOf(Date);
      expect(result.date.toISOString()).toBe(iso);
    }
  });

  it("rejects an undefined value with a 400", () => {
    const result = parseExpectedUpdatedAt(undefined);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(400);
      expect(result.error).toMatch(/expectedUpdatedAt is required/);
    }
  });

  it("rejects a null value with a 400", () => {
    const result = parseExpectedUpdatedAt(null);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(400);
    }
  });

  it("rejects an empty string with a 400", () => {
    const result = parseExpectedUpdatedAt("");
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(400);
      expect(result.error).toMatch(/required/);
    }
  });

  it("rejects a non-string value (number) with a 400", () => {
    const result = parseExpectedUpdatedAt(1700000000000);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(400);
    }
  });

  it("rejects a malformed timestamp string with a 400 'Invalid' error", () => {
    const result = parseExpectedUpdatedAt("not-a-real-date");
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(400);
      expect(result.error).toMatch(/Invalid expectedUpdatedAt/);
    }
  });
});
