import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import { cleanup, render, fireEvent, waitFor } from "@testing-library/react";
import "@testing-library/jest-dom/vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { getListClientsQueryKey } from "@workspace/api-client-react";
import { Router } from "wouter";
import { memoryLocation } from "wouter/memory-location";

vi.mock("@/hooks/use-toast", () => ({
  useToast: () => ({ toast: vi.fn(), dismiss: vi.fn(), toasts: [] }),
}));

// jsdom has no ResizeObserver; some radix primitives rendered by this page
// (e.g. the Switch) read it on mount.
class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}
(globalThis as { ResizeObserver?: unknown }).ResizeObserver = ResizeObserverStub;

import CreateQuote from "./create-quote";
import { LanguageProvider } from "@/lib/i18n";

// A single existing customer the dedup-reuse paths should attach new
// quotes to instead of spawning a duplicate.
const EXISTING_CLIENTS = [
  {
    id: 7,
    firstName: "John",
    lastName: "Doe",
    email: "john@example.com",
    phone: "555-111-2222",
    address: "1 Main St",
    status: "active",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  },
];

interface RecordedCall {
  method: string;
  path: string;
  body: any;
}

let calls: RecordedCall[] = [];

function pathOf(input: RequestInfo | URL): string {
  const raw = typeof input === "string" ? input : input.toString();
  // Drop any BASE_URL prefix / query string so matching is robust.
  return raw.replace(/^https?:\/\/[^/]+/, "").split("?")[0];
}

// A configurable fetch mock that records every request (method + path +
// parsed JSON body) and returns canned responses for the endpoints the
// create-quote submit chain touches.
function installFetchMock() {
  calls = [];
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const method = (init?.method || "GET").toUpperCase();
    const path = pathOf(input);
    let body: any = undefined;
    if (typeof init?.body === "string") {
      try {
        body = JSON.parse(init.body);
      } catch {
        body = init.body;
      }
    }
    calls.push({ method, path, body });

    const json = (data: unknown, status = 200) =>
      new Response(JSON.stringify(data), {
        status,
        headers: { "Content-Type": "application/json" },
      });

    if (path.endsWith("/api/clients") && method === "GET") {
      return json(EXISTING_CLIENTS);
    }
    if (path.endsWith("/api/clients") && method === "POST") {
      // The new-client branch: server invents an id for the inserted row.
      return json({ id: 999, ...(body || {}) });
    }
    if (path.endsWith("/api/workers")) {
      return json([]);
    }
    if (path.endsWith("/api/estimates") && method === "POST") {
      return json({
        id: 100,
        estimateNumber: "RCC-100",
        clientId: body?.clientId,
        updatedAt: "2026-02-01T00:00:00.000Z",
      });
    }
    if (path.endsWith("/api/leads/from-quote")) {
      return json({ id: 200 });
    }
    // Everything else (e.g. estimate photo lookups) → empty list.
    return json([]);
  });
  (globalThis as { fetch: typeof fetch }).fetch = fetchMock as unknown as typeof fetch;
}

async function renderCreateQuote(initialPath: string) {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false, gcTime: 0, refetchOnWindowFocus: false },
      mutations: { retry: false },
    },
  });
  const memory = memoryLocation({ path: initialPath });
  const utils = render(
    <QueryClientProvider client={queryClient}>
      <LanguageProvider>
        <Router hook={memory.hook as unknown as Parameters<typeof Router>[0]["hook"]}>
          <CreateQuote />
        </Router>
      </LanguageProvider>
    </QueryClientProvider>,
  );

  // Wait until the existing-clients query has resolved into the cache so
  // the component's `existingClients` is populated before we submit — the
  // name-match branch depends on it being loaded.
  await waitFor(() =>
    expect(queryClient.getQueryData(getListClientsQueryKey())).toHaveLength(
      EXISTING_CLIENTS.length,
    ),
  );

  return utils;
}

function fillRequiredFields(
  container: HTMLElement,
  opts: { clientName: string },
) {
  const setInput = (selector: string, value: string) => {
    const el = container.querySelector<HTMLInputElement | HTMLTextAreaElement>(selector);
    if (!el) throw new Error(`Missing field: ${selector}`);
    fireEvent.input(el, { target: { value } });
  };
  // clientName, projectManagerName and scopeOfWork are the three
  // `required` fields gating react-hook-form's submit.
  setInput('input[name="clientName"]', opts.clientName);
  setInput('input[name="projectManagerName"]', "Bob PM");
  setInput('textarea[name="scopeOfWork"]', "Pour a new driveway");
}

function submitPublish(container: HTMLElement) {
  const btn = container.querySelector<HTMLButtonElement>(
    '[data-testid="button-publish-quote"]',
  );
  if (!btn) throw new Error("Publish button not found");
  fireEvent.click(btn);
}

function estimatePost(): RecordedCall | undefined {
  return calls.find((c) => c.path.endsWith("/api/estimates") && c.method === "POST");
}

function clientPosts(): RecordedCall[] {
  return calls.filter((c) => c.path.endsWith("/api/clients") && c.method === "POST");
}

// Flip a labelled Radix switch (e.g. "Government Contract") on the page.
function toggleSwitch(container: HTMLElement, labelText: string) {
  const span = Array.from(container.querySelectorAll("label span")).find(
    (s) => s.textContent === labelText,
  );
  const btn = span?.closest("label")?.querySelector<HTMLButtonElement>('button[role="switch"]');
  if (!btn) throw new Error(`Switch not found for label: ${labelText}`);
  fireEvent.click(btn);
}

describe("CreateQuote — solicitation number can't silently disappear", () => {
  beforeEach(() => {
    installFetchMock();
  });
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it("blocks publish and shows the inline error when the toggle is ON and the number is blank", async () => {
    const { container } = await renderCreateQuote("/create-quote");

    fillRequiredFields(container, { clientName: "Gov Client" });
    toggleSwitch(container, "Government Contract");
    // Field appears but stays blank.
    await waitFor(() =>
      expect(container.querySelector('[data-testid="input-solicitation-number"]')).toBeTruthy(),
    );
    submitPublish(container);

    await waitFor(() =>
      expect(container.querySelector('[data-testid="error-solicitation-number"]')).toBeTruthy(),
    );
    // Validation stopped the whole create chain — nothing was saved.
    expect(estimatePost()).toBeUndefined();
    expect(clientPosts()).toHaveLength(0);
  });

  it("saves the trimmed solicitation number in the metadata JSON when the toggle is ON", async () => {
    const { container } = await renderCreateQuote("/create-quote");

    fillRequiredFields(container, { clientName: "Gov Client" });
    toggleSwitch(container, "Government Contract");
    await waitFor(() =>
      expect(container.querySelector('[data-testid="input-solicitation-number"]')).toBeTruthy(),
    );
    const input = container.querySelector<HTMLInputElement>(
      '[data-testid="input-solicitation-number"]',
    )!;
    fireEvent.input(input, { target: { value: "  W912QR-26-B-0007  " } });
    submitPublish(container);

    await waitFor(() => expect(estimatePost()).toBeTruthy());
    const meta = JSON.parse(estimatePost()!.body.notes);
    expect(meta.governmentContract).toBe(true);
    expect(meta.solicitationNumber).toBe("W912QR-26-B-0007");
  });

  it("clears a previously entered number when the toggle is turned OFF before saving", async () => {
    const { container } = await renderCreateQuote("/create-quote");

    fillRequiredFields(container, { clientName: "Gov Client" });
    toggleSwitch(container, "Government Contract");
    await waitFor(() =>
      expect(container.querySelector('[data-testid="input-solicitation-number"]')).toBeTruthy(),
    );
    fireEvent.input(
      container.querySelector<HTMLInputElement>('[data-testid="input-solicitation-number"]')!,
      { target: { value: "W912QR-26-B-0007" } },
    );
    // Turn the toggle back OFF — the stale number must not survive.
    toggleSwitch(container, "Government Contract");
    submitPublish(container);

    await waitFor(() => expect(estimatePost()).toBeTruthy());
    const meta = JSON.parse(estimatePost()!.body.notes);
    expect(meta.governmentContract).toBe(false);
    expect(meta.solicitationNumber).toBe("");
  });
});

describe("CreateQuote — second quote never spawns a duplicate customer", () => {
  beforeEach(() => {
    installFetchMock();
  });
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  // Branch 1: arrived via "Add separate lead" (?clientId=7). The estimate
  // must attach to that exact client id and NO POST /api/clients may fire.
  it("attaches to the prefilled client id and creates no new client", async () => {
    const { container } = await renderCreateQuote("/create-quote?clientId=7");

    // Even though the page prefills from the URL client, type a *different*
    // name to prove the prefilled id wins over name-matching.
    fillRequiredFields(container, { clientName: "Totally Different Name" });
    submitPublish(container);

    await waitFor(() => expect(estimatePost()).toBeTruthy());
    expect(estimatePost()?.body?.clientId).toBe(7);
    expect(clientPosts()).toHaveLength(0);
  });

  // Branch 2: no ?clientId, but the typed name matches an existing client.
  // The estimate reuses that client's id and creates no new client.
  it("reuses the name-matched client and creates no new client", async () => {
    const { container } = await renderCreateQuote("/create-quote");

    fillRequiredFields(container, { clientName: "John Doe" });
    submitPublish(container);

    await waitFor(() => expect(estimatePost()).toBeTruthy());
    expect(estimatePost()?.body?.clientId).toBe(7);
    expect(clientPosts()).toHaveLength(0);
  });

  // Branch 3: no ?clientId and no name match → a brand-new client row is
  // created and the estimate links to its server-assigned id.
  it("creates a new client when there is no prefill and no match", async () => {
    const { container } = await renderCreateQuote("/create-quote");

    fillRequiredFields(container, { clientName: "Brand New" });
    submitPublish(container);

    await waitFor(() => expect(estimatePost()).toBeTruthy());
    expect(clientPosts()).toHaveLength(1);
    expect(estimatePost()?.body?.clientId).toBe(999);
  });
});
