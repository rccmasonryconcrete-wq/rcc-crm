import { describe, it, expect, afterEach, vi } from "vitest";
import { cleanup, render, waitFor } from "@testing-library/react";
import "@testing-library/jest-dom/vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Router } from "wouter";
import { memoryLocation } from "wouter/memory-location";
import {
  CUSTOMER_DAMAGES_LIABILITY_TERM_EN,
  CUSTOMER_LEGAL_TERMS_EN,
  CUSTOMER_PAYMENT_TERMS_EN,
  CUSTOMER_WATERPROOFING_TERM_EN,
  formatCustomerTerm,
  snapshotCustomerTerms,
} from "@workspace/customer-terms";

vi.mock("@/hooks/use-toast", () => ({
  useToast: () => ({ toast: vi.fn(), dismiss: vi.fn(), toasts: [] }),
}));

class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}
(globalThis as { ResizeObserver?: unknown }).ResizeObserver = ResizeObserverStub;

import ViewQuote from "./view-quote";
import { LanguageProvider } from "@/lib/i18n";

function pathOf(input: RequestInfo | URL): string {
  const raw = typeof input === "string" ? input : input.toString();
  return raw.replace(/^https?:\/\/[^/]+/, "").split("?")[0];
}

function makeEstimate(quoteDataOverrides: Record<string, unknown>) {
  return {
    id: 5,
    clientId: 88,
    estimateNumber: "7001",
    title: "Quote - Jane Doe",
    status: "published",
    lineItems: [{ description: "Driveway", quantity: 1, unit: "ea", unitPrice: 5000, total: 5000 }],
    subtotal: "5000",
    taxRate: "0",
    taxAmount: "0",
    total: "5000",
    notes: JSON.stringify({
      _quoteData: true,
      date: "2026-08-01",
      clientName: "Jane Doe",
      clientEmail: "jane@example.com",
      scopeOfWork: "Pour a new driveway",
      deposits: { scheduling: 25, commencement: 50, completion: 25 },
      ...quoteDataOverrides,
    }),
    createdAt: "2026-08-01T00:00:00.000Z",
    updatedAt: "2026-08-01T00:00:00.000Z",
  };
}

function installFetchMock(estimate: unknown) {
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const method = (init?.method || "GET").toUpperCase();
    const path = pathOf(input);
    const json = (data: unknown, status = 200) =>
      new Response(JSON.stringify(data), {
        status,
        headers: { "Content-Type": "application/json" },
      });
    if (path.endsWith("/api/estimates/5") && method === "GET") return json(estimate);
    if (path.endsWith("/api/signing-status")) return json({ status: "none" });
    if (path.endsWith("/api/companies/current/identity")) return json(null, 404);
    return json([]);
  });
  (globalThis as { fetch: typeof fetch }).fetch = fetchMock as unknown as typeof fetch;
}

async function renderViewQuote(estimate: unknown) {
  installFetchMock(estimate);
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false, gcTime: 0, refetchOnWindowFocus: false },
      mutations: { retry: false },
    },
  });
  const memory = memoryLocation({ path: "/view-quote/5" });
  const utils = render(
    <QueryClientProvider client={queryClient}>
      <LanguageProvider>
        <Router hook={memory.hook as unknown as Parameters<typeof Router>[0]["hook"]}>
          <ViewQuote />
        </Router>
      </LanguageProvider>
    </QueryClientProvider>,
  );
  // Wait for the estimate to load and the document to render.
  await waitFor(() => expect(utils.container.textContent).toContain("Jane Doe"));
  return utils;
}

describe("ViewQuote — solicitation number block", () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
    localStorage.removeItem("rcc-lang");
  });

  it("renders the Government Contract / Solicitation No. block on a government quote", async () => {
    const { container } = await renderViewQuote(
      makeEstimate({ governmentContract: true, solicitationNumber: "W912QR-26-B-0007" }),
    );
    const block = container.querySelector('[data-testid="text-solicitation-number"]');
    expect(block).toBeTruthy();
    expect(block!.textContent).toContain("Government Contract");
    expect(block!.textContent).toContain("Solicitation No. W912QR-26-B-0007");
  });

  it("does not render the block on a non-government quote", async () => {
    const { container } = await renderViewQuote(
      makeEstimate({ governmentContract: false, solicitationNumber: "" }),
    );
    expect(container.querySelector('[data-testid="text-solicitation-number"]')).toBeNull();
  });

  it("shows permit responsibility and the complete signing terms to the client", async () => {
    const { container } = await renderViewQuote(
      makeEstimate({ governmentContract: false, solicitationNumber: "" }),
    );

    const permitNotice = container.querySelector('[data-testid="permit-fee-notice"]');
    expect(permitNotice).toHaveTextContent("Permit Fees");
    expect(permitNotice).toHaveTextContent(CUSTOMER_PAYMENT_TERMS_EN.permitFees);

    for (const term of Object.values(CUSTOMER_PAYMENT_TERMS_EN)) {
      expect(container).toHaveTextContent(term);
    }
    for (const term of [
      ...CUSTOMER_LEGAL_TERMS_EN,
      CUSTOMER_WATERPROOFING_TERM_EN,
      CUSTOMER_DAMAGES_LIABILITY_TERM_EN,
    ]) {
      expect(container).toHaveTextContent(formatCustomerTerm(term, "").replace(/\s+/g, " "));
    }
  });

  it("keeps the complete signing terms available in Spanish", async () => {
    localStorage.setItem("rcc-lang", "es");
    const { container } = await renderViewQuote(
      makeEstimate({ governmentContract: false, solicitationNumber: "" }),
    );

    for (const text of [
      "Cargos de Permisos",
      "Todos los trabajos están sujetos a un cargo del 3.5%",
      "El cliente es responsable de todos los cargos de permisos requeridos",
      "Esta cotización es válida durante 30 días",
      "Este documento es un acuerdo vinculante",
      "Este acuerdo cubre únicamente el trabajo descrito explícitamente",
      "Los cambios al Alcance del Trabajo original",
      "cuenta con licencia y seguro completos",
      "Después de la instalación, el concreto y la mampostería nuevos deben curarse",
      "Impermeabilización",
      "Daños y Responsabilidad",
    ]) {
      expect(container).toHaveTextContent(text);
    }
  });

  it("uses the retained policy rather than current wording in both languages", async () => {
    const customerTerms = snapshotCustomerTerms("Original Contractor");
    customerTerms.legal[0] = "Original accepted English policy.";
    customerTerms.spanish!.legal[0] = "Política original aceptada.";
    localStorage.setItem("rcc-lang", "es");
    const { container } = await renderViewQuote({ ...makeEstimate({}), customerTerms });
    expect(container).toHaveTextContent("Política original aceptada.");
    expect(container).toHaveTextContent("Original Contractor");
    expect(container).not.toHaveTextContent("Esta cotización es válida durante 30 días");
  });
});
