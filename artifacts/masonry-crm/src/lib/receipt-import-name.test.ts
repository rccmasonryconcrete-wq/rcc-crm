import { describe, it, expect } from "vitest";
import { resolveReceiptImportName } from "./receipt-import-name";

describe("resolveReceiptImportName", () => {
  it("uses the AI suggestedName when present, trimmed", () => {
    expect(resolveReceiptImportName("Home Depot Receipt 2025-01-15", "IMG_1234")).toBe(
      "Home Depot Receipt 2025-01-15",
    );
    expect(resolveReceiptImportName("  Lowe's Receipt  ", "IMG_1234")).toBe("Lowe's Receipt");
  });

  it("keeps the filename fallback when suggestedName is null", () => {
    expect(resolveReceiptImportName(null, "IMG_1234")).toBe("IMG_1234");
  });

  it("keeps the filename fallback when suggestedName is undefined (absent from response)", () => {
    expect(resolveReceiptImportName(undefined, "IMG_1234")).toBe("IMG_1234");
  });

  it("keeps the filename fallback when suggestedName is blank or whitespace", () => {
    expect(resolveReceiptImportName("", "IMG_1234")).toBe("IMG_1234");
    expect(resolveReceiptImportName("   ", "IMG_1234")).toBe("IMG_1234");
  });

  it("keeps the filename fallback when suggestedName is malformed (non-string)", () => {
    expect(resolveReceiptImportName(123 as unknown, "IMG_1234")).toBe("IMG_1234");
    expect(resolveReceiptImportName({ name: "x" } as unknown, "IMG_1234")).toBe("IMG_1234");
    expect(resolveReceiptImportName(["a"] as unknown, "IMG_1234")).toBe("IMG_1234");
  });
});
