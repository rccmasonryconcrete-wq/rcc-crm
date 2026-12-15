import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import { cleanup, render, waitFor } from "@testing-library/react";
import "@testing-library/jest-dom/vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Router } from "wouter";
import { memoryLocation } from "wouter/memory-location";

vi.mock("@/hooks/use-toast", () => ({
  useToast: () => ({ toast: vi.fn(), dismiss: vi.fn(), toasts: [] }),
}));

// jsdom has no ResizeObserver; radix primitives on this page read it on mount.
class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}
(globalThis as { ResizeObserver?: unknown }).ResizeObserver = ResizeObserverStub;

import EditQuote from "./edit-quote";
import { LanguageProvider } from "@/lib/i18n";

function pathOf(input: RequestInfo | URL): string {
  const raw = typeof input === "string" ? input : input.toString();
  return raw.replace(/^https?:\/\/[^/]+/, "").split("?")[0];
}

// A saved government-contract quote, as the API returns it.
function govEstimate() {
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
      clientPhone: "555-0001",
      clientAddress: "1 Main St",
      projectManagerName: "Bob PM",
      projectManagerPhone: "",
      permitNeeded: false,
      governmentContract: true,
      solicitationNumber: "W912QR-26-B-0007",
      commercial: false,
      scopeOfWork: "Pour a new driveway",
      additionalNotes: "",
      deposits: { scheduling: 25, commencement: 50, completion: 25 },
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
    if (path.endsWith("/api/workers")) return json([]);
    return json([]);
  });
  (globalThis as { fetch: typeof fetch }).fetch = fetchMock as unknown as typeof fetch;
}

async function renderEditQuote() {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false, gcTime: 0, refetchOnWindowFocus: false },
      mutations: { retry: false },
    },
  });
  const memory = memoryLocation({ path: "/edit-quote/5" });
  return render(
    <QueryClientProvider client={queryClient}>
      <LanguageProvider>
        <Router hook={memory.hook as unknown as Parameters<typeof Router>[0]["hook"]}>
          <EditQuote />
        </Router>
      </LanguageProvider>
    </QueryClientProvider>,
  );
}

describe("EditQuote — reopening a saved government quote", () => {
  beforeEach(() => {
    installFetchMock(govEstimate());
  });
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it("pre-fills the solicitation number field from the saved metadata", async () => {
    const { container } = await renderEditQuote();

    // The government toggle hydrates ON, revealing the field with the
    // saved number — the round-trip through metadata JSON lost nothing.
    await waitFor(() => {
      const input = container.querySelector<HTMLInputElement>(
        '[data-testid="input-solicitation-number"]',
      );
      expect(input).toBeTruthy();
      expect(input!.value).toBe("W912QR-26-B-0007");
    });
  });
});
