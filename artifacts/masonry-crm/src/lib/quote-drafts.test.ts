import { describe, it, expect } from "vitest";
import { isAdminCreatedDraft, draftReachedOut, siteVisitDatePassed } from "./quote-drafts";

describe("isAdminCreatedDraft", () => {
  it("accepts a draft whose notes carry _quoteData without _customerRequest", () => {
    expect(
      isAdminCreatedDraft({ status: "draft", notes: JSON.stringify({ _quoteData: true }) }),
    ).toBe(true);
  });

  it("rejects customer-request drafts (they have their own dashboard rows)", () => {
    expect(
      isAdminCreatedDraft({
        status: "draft",
        notes: JSON.stringify({ _quoteData: true, _customerRequest: true }),
      }),
    ).toBe(false);
    expect(
      isAdminCreatedDraft({ status: "draft", notes: JSON.stringify({ _customerRequest: true }) }),
    ).toBe(false);
  });

  it("rejects non-draft statuses, missing notes, and unparseable notes", () => {
    expect(
      isAdminCreatedDraft({ status: "published", notes: JSON.stringify({ _quoteData: true }) }),
    ).toBe(false);
    expect(isAdminCreatedDraft({ status: "draft", notes: null })).toBe(false);
    expect(isAdminCreatedDraft({ status: "draft", notes: "" })).toBe(false);
    expect(isAdminCreatedDraft({ status: "draft", notes: "not json" })).toBe(false);
    expect(isAdminCreatedDraft({ status: "draft", notes: '"just a string"' })).toBe(false);
  });
});

describe("siteVisitDatePassed", () => {
  const TODAY = "2026-08-11";

  it("is true only for dates strictly before today", () => {
    expect(siteVisitDatePassed("2026-08-10", TODAY)).toBe(true);
    expect(siteVisitDatePassed("2025-12-31", TODAY)).toBe(true);
    expect(siteVisitDatePassed("2026-08-11", TODAY)).toBe(false); // today = not passed yet
    expect(siteVisitDatePassed("2026-08-12", TODAY)).toBe(false);
  });

  it("tolerates surrounding whitespace", () => {
    expect(siteVisitDatePassed(" 2026-08-10 ", TODAY)).toBe(true);
  });

  it("is false for missing or malformed dates", () => {
    expect(siteVisitDatePassed(null, TODAY)).toBe(false);
    expect(siteVisitDatePassed(undefined, TODAY)).toBe(false);
    expect(siteVisitDatePassed("", TODAY)).toBe(false);
    expect(siteVisitDatePassed("yesterday", TODAY)).toBe(false);
    expect(siteVisitDatePassed("2026-8-1", TODAY)).toBe(false);
    expect(siteVisitDatePassed("2026-08-10", "not-a-date")).toBe(false);
  });
});

describe("draftReachedOut", () => {
  it("reads the _reachedOut flag out of the notes JSON", () => {
    expect(draftReachedOut(JSON.stringify({ _quoteData: true, _reachedOut: true }))).toBe(true);
    expect(draftReachedOut(JSON.stringify({ _quoteData: true }))).toBe(false);
  });

  it("is false for empty, non-string, or unparseable notes", () => {
    expect(draftReachedOut(null)).toBe(false);
    expect(draftReachedOut(undefined)).toBe(false);
    expect(draftReachedOut("")).toBe(false);
    expect(draftReachedOut("not json")).toBe(false);
  });
});
