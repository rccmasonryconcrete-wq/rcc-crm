import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import "@testing-library/jest-dom/vitest";
import fs from "node:fs";
import path from "node:path";

// Settings reads companyName/companyId off the auth context.
vi.mock("@/components/auth-provider", () => ({
  useAuthContext: () => ({
    isLoading: false,
    hasSession: true,
    pinVerified: true,
    verifiedPortal: "admin",
    companyName: "Acme Masonry",
    companyId: 1,
    portalChoice: "admin" as const,
    setPortalChoice: vi.fn(),
    refreshPinStatus: vi.fn(async () => {}),
    logout: vi.fn(),
  }),
}));

vi.mock("@/hooks/use-toast", () => ({
  useToast: () => ({ toast: vi.fn(), dismiss: vi.fn(), toasts: [] }),
}));

// The typed client is used for the invites card; keep it inert here.
vi.mock("@/lib/api", () => ({
  apiGet: vi.fn(async () => []),
  apiSend: vi.fn(async () => ({})),
}));

vi.mock("@/lib/open-server-doc", () => ({
  openServerDoc: vi.fn(async () => ({ ok: true })),
  fetchServerDocBlob: vi.fn(async () => ({ ok: true })),
}));

import Settings from "./settings";
import { LanguageProvider } from "@/lib/i18n";

const COMPANY_WITH_DOCS = {
  id: 1,
  name: "Acme Masonry",
  email: "office@acme.test",
  emailDisplayName: "Acme Masonry",
  phone: "555-0100",
  generalLiabilityDocName: "gl-cert.pdf",
  generalLiabilityDocPath: "/objects/insurance/gl-cert.pdf",
  workersCompDocName: "wc-cert.pdf",
  workersCompDocPath: "/objects/insurance/wc-cert.pdf",
  logoUrl: null,
  autoJobReminderEnabled: true,
  autoJobReminderLeadDays: 2,
  paymentReminderEmailEnabled: true,
  googleReviewLink: "",
};

const COMPANY_WITHOUT_DOCS = {
  ...COMPANY_WITH_DOCS,
  generalLiabilityDocName: null,
  generalLiabilityDocPath: null,
  workersCompDocName: null,
  workersCompDocPath: null,
};

let originalFetch: typeof fetch | undefined;

function stubFetch(company: Record<string, unknown>) {
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    let body: unknown = {};
    if (url.includes("/api/companies/current")) body = company;
    else if (url.includes("/api/auth/companies")) body = [{ id: 1, name: "Acme Masonry" }];
    else if (url.includes("/api/")) body = {};
    return {
      ok: true,
      status: 200,
      json: async () => body,
    } as unknown as Response;
  });
  (globalThis as { fetch: typeof fetch }).fetch = fetchMock as unknown as typeof fetch;
  return fetchMock;
}

beforeEach(() => {
  originalFetch = (globalThis as { fetch?: typeof fetch }).fetch;
  // jsdom doesn't ship ResizeObserver, which Radix's Switch depends on.
  if (!(globalThis as { ResizeObserver?: unknown }).ResizeObserver) {
    (globalThis as { ResizeObserver: unknown }).ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    };
  }
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  if (originalFetch) (globalThis as { fetch: typeof fetch }).fetch = originalFetch;
});

describe("Settings — Insurance Documents card", () => {
  // Regression guard: insurance translations were recently moved to
  // admin-only keys when the worker portal dropped this section. Because
  // t() keys are untyped, a deleted key renders as the raw key string
  // instead of failing the build — so assert real translated labels here.
  it("renders translated GL / WC rows with View & Download when docs are on file", async () => {
    stubFetch(COMPANY_WITH_DOCS);
    render(
      <LanguageProvider>
        <Settings />
      </LanguageProvider>,
    );

    await waitFor(() => {
      expect(screen.getByText("Insurance Documents")).toBeInTheDocument();
    });
    expect(screen.getByText("General Liability Insurance")).toBeInTheDocument();
    expect(screen.getByText("Workers' Comp Insurance")).toBeInTheDocument();

    // Raw keys leaking through would mean the translation was deleted.
    expect(screen.queryByText(/settings\.insurance\./)).not.toBeInTheDocument();

    await waitFor(() => {
      expect(screen.getByText("On file: gl-cert.pdf")).toBeInTheDocument();
    });
    expect(screen.getByText("On file: wc-cert.pdf")).toBeInTheDocument();

    // One View + one Download button per document row.
    expect(screen.getAllByRole("button", { name: /View/ })).toHaveLength(2);
    expect(screen.getAllByRole("button", { name: /Download/ })).toHaveLength(2);
  });

  it("hides View/Download and shows the empty-state copy when no docs are on file", async () => {
    stubFetch(COMPANY_WITHOUT_DOCS);
    render(
      <LanguageProvider>
        <Settings />
      </LanguageProvider>,
    );

    await waitFor(() => {
      expect(screen.getAllByText("No document uploaded yet.")).toHaveLength(2);
    });
    expect(screen.queryByRole("button", { name: /Download/ })).not.toBeInTheDocument();
  });
});

describe("Settings — i18n key coverage", () => {
  // Every t("...") key used by settings.tsx must exist in BOTH the EN and
  // ES dictionaries. This catches the "deleted a shared key" failure mode
  // at test time instead of as raw key text on screen.
  it('every t("...") key in settings.tsx exists in EN and ES dictionaries', () => {
    const pageSrc = fs.readFileSync(path.resolve(__dirname, "settings.tsx"), "utf8");
    const i18nSrc = fs.readFileSync(
      path.resolve(__dirname, "../lib/i18n.tsx"),
      "utf8",
    );

    const usedKeys = new Set<string>();
    for (const m of pageSrc.matchAll(/\bt\(\s*"([^"]+)"/g)) usedKeys.add(m[1]);
    expect(usedKeys.size).toBeGreaterThan(50);

    const enStart = i18nSrc.indexOf("const EN: Dict = {");
    const esStart = i18nSrc.indexOf("const ES: Dict = {");
    expect(enStart).toBeGreaterThan(-1);
    expect(esStart).toBeGreaterThan(enStart);

    const collectKeys = (section: string) => {
      const keys = new Set<string>();
      for (const m of section.matchAll(/^\s*"([^"]+)":\s*"/gm)) keys.add(m[1]);
      return keys;
    };
    const enKeys = collectKeys(i18nSrc.slice(enStart, esStart));
    const esKeys = collectKeys(i18nSrc.slice(esStart));

    const missingEn = [...usedKeys].filter((k) => !enKeys.has(k));
    const missingEs = [...usedKeys].filter((k) => !esKeys.has(k));
    expect(missingEn, `Keys used in settings.tsx missing from EN: ${missingEn.join(", ")}`).toEqual([]);
    expect(missingEs, `Keys used in settings.tsx missing from ES: ${missingEs.join(", ")}`).toEqual([]);
  });
});
