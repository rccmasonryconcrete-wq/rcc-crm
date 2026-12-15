import { describe, it, expect, beforeEach, vi } from "vitest";

vi.mock("@workspace/db", async () => {
  const actual = await vi.importActual<typeof import("@workspace/db")>("@workspace/db");
  const { mockDb } = await import("../test/dbMock");
  return { ...actual, db: mockDb };
});

import {
  getCompanyIdentity,
  isRccCompanyName,
  identityContactLines,
  identityFooterLine,
} from "./companyIdentity";
import { queueDbResults, resetDbQueue } from "../test/dbMock";

function companyRow(overrides: Record<string, unknown> = {}) {
  return {
    name: "Bluebird Concrete Co",
    phone: null,
    website: null,
    address: null,
    email: null,
    emailDisplayName: null,
    logoUrl: null,
    ...overrides,
  };
}

describe("getCompanyIdentity (white-label branding)", () => {
  beforeEach(() => {
    resetDbQueue();
  });

  it("keeps the historical RCC identity for legacy no-company contexts", async () => {
    const identity = await getCompanyIdentity(null);
    expect(identity.isRcc).toBe(true);
    expect(identity.name).toBe("RCC Masonry & Concrete");
    expect(identity.shortName).toBe("RCC");
    expect(identity.phone).toBe("(224) 441-5284 (Office: 7am\u20133pm)");
    expect(identity.website).toBe("rccmasonryconcrete.com");
    expect(identity.address).toBe("28932 IL-120 Lakemoor IL");
  });

  it("backfills RCC's blanks from the historical constants (its row predates branding fields)", async () => {
    queueDbResults([companyRow({ name: "RCC Masonry & Concrete" })]);
    const identity = await getCompanyIdentity(1);
    expect(identity.isRcc).toBe(true);
    expect(identity.shortName).toBe("RCC");
    expect(identity.phone).toBe("(224) 441-5284 (Office: 7am\u20133pm)");
    expect(identity.email).toBe("Rccmanagement@outlook.com");
    expect(identity.website).toBe("rccmasonryconcrete.com");
    expect(identityFooterLine(identity)).toBe("RCC Masonry • Concrete • Asphalt");
  });

  it("never leaks RCC's contact details into another company's identity", async () => {
    queueDbResults([
      companyRow({ phone: "555-000-1111", email: "hi@bluebird.example" }),
    ]);
    const identity = await getCompanyIdentity(7);
    expect(identity.isRcc).toBe(false);
    expect(identity.name).toBe("Bluebird Concrete Co");
    expect(identity.shortName).toBe("Bluebird Concrete Co");
    expect(identity.phone).toBe("555-000-1111");
    expect(identity.website).toBeNull(); // RCC-only website
    expect(identity.address).toBeNull(); // blank stays blank — no RCC address
    const rendered =
      identityContactLines(identity).join("\n") + identityFooterLine(identity) + identity.emailDisplayName;
    expect(rendered).not.toMatch(/RCC|Rivera|Lakemoor|441-5284/i);
  });

  it("a non-RCC company with all-blank contact fields renders nothing rather than RCC's details", async () => {
    queueDbResults([companyRow()]);
    const identity = await getCompanyIdentity(7);
    expect(identityContactLines(identity)).toEqual([]);
    expect(identityFooterLine(identity)).toBe("Bluebird Concrete Co");
  });

  it("isRccCompanyName matches only a leading standalone RCC word", () => {
    expect(isRccCompanyName("RCC Masonry & Concrete")).toBe(true);
    expect(isRccCompanyName("rcc masonry")).toBe(true);
    expect(isRccCompanyName("Bluebird Concrete Co")).toBe(false);
    expect(isRccCompanyName("RCCX Corp")).toBe(false);
  });
});
