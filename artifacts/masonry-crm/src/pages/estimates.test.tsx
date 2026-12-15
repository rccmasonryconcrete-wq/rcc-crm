import { describe, it, expect, afterEach, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import "@testing-library/jest-dom/vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Router } from "wouter";
import { memoryLocation } from "wouter/memory-location";

vi.mock("@/hooks/use-toast", () => ({
  useToast: () => ({ toast: vi.fn(), dismiss: vi.fn(), toasts: [] }),
}));

vi.mock("@/components/auth-provider", () => ({
  useAuthContext: () => ({ verifiedPortal: "admin" }),
}));

import Estimates from "./estimates";
import { LanguageProvider } from "@/lib/i18n";

// Three "new" leads, deliberately returned by the API in NON-sorted order
// (middle, oldest, newest) so the assertion only passes if the page applies
// its own descending-createdAt sort rather than trusting fetch order.
const LEADS = [
  {
    id: 2,
    firstName: "Middle",
    lastName: "Lead",
    email: "middle@example.com",
    phone: "555-0002",
    stage: "new",
    createdAt: "2026-05-02T00:00:00.000Z",
  },
  {
    id: 1,
    firstName: "Oldest",
    lastName: "Lead",
    email: "oldest@example.com",
    phone: "555-0001",
    stage: "new",
    createdAt: "2026-05-01T00:00:00.000Z",
  },
  {
    id: 3,
    firstName: "Newest",
    lastName: "Lead",
    email: "newest@example.com",
    phone: "555-0003",
    stage: "new",
    createdAt: "2026-05-03T00:00:00.000Z",
  },
];

function renderEstimatesPage() {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false, gcTime: 0, refetchOnWindowFocus: false },
      mutations: { retry: false },
    },
  });
  const memory = memoryLocation({ path: "/estimates" });
  return render(
    <QueryClientProvider client={queryClient}>
      <LanguageProvider>
        <Router hook={memory.hook as unknown as Parameters<typeof Router>[0]["hook"]}>
          <Estimates />
        </Router>
      </LanguageProvider>
    </QueryClientProvider>,
  );
}

function mockFetch(leads: unknown[]) {
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input.toString();
    if (url.includes("/api/leads")) {
      return new Response(JSON.stringify(leads), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    // /api/estimates and anything else → empty list.
    return new Response("[]", {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  });
  (globalThis as { fetch: typeof fetch }).fetch = fetchMock as unknown as typeof fetch;
}

describe("Estimates — New Leads list ordering", () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  // Regression guard for task #308: the New Leads list must render the
  // most-recently-created lead at the top and the oldest at the bottom,
  // regardless of the order the API returns them in. If the descending
  // createdAt sort in `filteredLeads` is removed, the rows would follow
  // fetch order (Middle, Oldest, Newest) and this test would fail.
  it("renders newest-created lead first, oldest last", async () => {
    mockFetch(LEADS);
    renderEstimatesPage();

    await waitFor(() =>
      expect(screen.getByTestId("row-lead-3")).toBeInTheDocument(),
    );

    const rows = Array.from(
      document.querySelectorAll<HTMLElement>('[data-testid^="row-lead-"]'),
    ).map((el) => el.getAttribute("data-testid"));

    // id 3 = newest (2026-05-03), id 2 = middle (2026-05-02), id 1 = oldest.
    expect(rows).toEqual(["row-lead-3", "row-lead-2", "row-lead-1"]);
  });
});

describe("Estimates — quote history", () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it("keeps previous-month quotes visible even when there is no lead card", async () => {
    const mayQuote = {
      id: 501,
      clientName: "May Customer",
      estimateNumber: "RCC-2026-0501",
      status: "published",
      title: "May Patio",
      total: 8200,
      createdAt: "2026-05-15T12:00:00.000Z",
    };
    const augustQuote = {
      ...mayQuote,
      id: 801,
      clientName: "August Customer",
      estimateNumber: "RCC-2026-0801",
      title: "August Driveway",
      createdAt: "2026-08-15T12:00:00.000Z",
    };
    mockFetchWithEstimates([], [mayQuote, augustQuote]);
    renderEstimatesPage();

    expect(await screen.findByTestId("row-quote-history-501")).toHaveTextContent("May Customer");
    expect(screen.getByTestId("button-view-history-quote-501")).toBeInTheDocument();

    fireEvent.change(screen.getByTestId("select-quote-history-month"), {
      target: { value: "2026-05" },
    });

    expect(screen.getByTestId("row-quote-history-501")).toBeInTheDocument();
    expect(screen.queryByTestId("row-quote-history-801")).not.toBeInTheDocument();
  });

  it("keeps draft estimates out of quote history", async () => {
    mockFetchWithEstimates([], [
      {
        id: 99,
        clientName: "Draft Customer",
        status: "draft",
        title: "Unpublished Draft",
        createdAt: "2026-05-10T12:00:00.000Z",
      },
    ]);
    renderEstimatesPage();

    expect(await screen.findByTestId("quote-history")).toBeInTheDocument();
    expect(screen.queryByTestId("row-quote-history-99")).not.toBeInTheDocument();
  });
});

describe("Estimates — missing New Lead recovery", () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it("previews candidates and allows selecting only safe rows", async () => {
    const requests: Array<{ url: string; method: string; body: unknown }> = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = (init?.method || "GET").toUpperCase();
      if (url.includes("/api/admin/missing-new-lead-recovery")) {
        requests.push({ url, method, body: init?.body ? JSON.parse(String(init.body)) : null });
        if (method === "POST") {
          return new Response(JSON.stringify({ summary: { created: 1, skipped: 0 }, outcomes: [] }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response(JSON.stringify({
          candidates: [
            {
              estimateId: 701,
              estimateNumber: "RCC-701",
              clientName: "Safe Customer",
              title: "Patio",
              total: "4500",
              safe: true,
              reason: "Safe: no matching lead.",
            },
            {
              estimateId: 702,
              estimateNumber: "RCC-702",
              clientName: "Ambiguous Customer",
              title: "Steps",
              total: "2200",
              safe: false,
              reason: "Ambiguous: an archived lead matches.",
            },
          ],
        }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("[]", {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });
    (globalThis as { fetch: typeof fetch }).fetch = fetchMock as unknown as typeof fetch;

    renderEstimatesPage();
    fireEvent.click(await screen.findByTestId("button-preview-missing-leads"));

    const safe = await screen.findByTestId("checkbox-recover-701");
    const ambiguous = await screen.findByTestId("checkbox-recover-702");
    expect(safe).toBeEnabled();
    expect(ambiguous).toBeDisabled();

    fireEvent.click(safe);
    fireEvent.click(screen.getByTestId("button-apply-missing-leads"));

    await waitFor(() =>
      expect(requests.some((request) =>
        request.method === "POST" &&
        JSON.stringify(request.body) === JSON.stringify({ estimateIds: [701] }),
      )).toBe(true),
    );
  });
});

describe("Estimates — follow-up sent double check mark", () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it("shows the double check only on leads with a follow-up email sent", async () => {
    mockFetch([
      { ...LEADS[0], lastReminderSentAt: "2026-05-05T12:00:00.000Z" },
      { ...LEADS[1], lastReminderSentAt: null },
      LEADS[2], // field absent entirely
    ]);
    renderEstimatesPage();

    await waitFor(() =>
      expect(screen.getByTestId("row-lead-2")).toBeInTheDocument(),
    );

    const badge = screen.getByTestId("icon-follow-up-sent-2");
    expect(badge).toBeInTheDocument();
    expect(badge).toHaveAttribute("aria-label", "Follow-up email sent");
    expect(screen.queryByTestId("icon-follow-up-sent-1")).not.toBeInTheDocument();
    expect(screen.queryByTestId("icon-follow-up-sent-3")).not.toBeInTheDocument();
  });
});

describe("Estimates — Move to RTP", () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  // Each "new" lead card must expose an in-place "Move to RTP" action that
  // advances the lead to the next pipeline stage (new → rtp) by PUTting
  // stage=rtp to the shared lead-update endpoint, then refreshes the list so
  // the resolved lead drops out of New Leads.
  it("advances a lead to rtp via the lead-update endpoint", async () => {
    const requests: Array<{ url: string; method: string; body: unknown }> = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = (init?.method || "GET").toUpperCase();
      if (url.includes("/api/leads") && method === "PUT") {
        requests.push({ url, method, body: init?.body ? JSON.parse(String(init.body)) : null });
        return new Response(JSON.stringify({ id: 3, stage: "rtp" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.includes("/api/leads")) {
        return new Response(JSON.stringify([LEADS[2]]), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("[]", {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });
    (globalThis as { fetch: typeof fetch }).fetch = fetchMock as unknown as typeof fetch;

    renderEstimatesPage();

    const btn = await screen.findByTestId("button-move-scheduled-3");
    fireEvent.click(btn);

    await waitFor(() => expect(requests.length).toBe(1));
    expect(requests[0].method).toBe("PUT");
    expect(requests[0].url).toContain("/api/leads/3");
    expect(requests[0].body).toMatchObject({ stage: "rtp" });
  });
});

// ---------------------------------------------------------------------------
// Signed-quote lead picker filter (task #352).
//
// A "signed quote — pick which lead to schedule" notification deep-links here
// as `/estimates?quote=:estimateId`. The page resolves that estimate to its
// client and narrows the New Leads list to just that client's matching "new"
// leads. The matching mirrors the backend `findSignedLeadMatch` tiers:
//   1. convertedToClientId === estimate.clientId
//   2. normalized email equality (trim + lowercase)
//   3. normalized phone equality (last 10 digits)
// A regression here would silently send staff to an unfiltered or empty list.
// ---------------------------------------------------------------------------

// The signed quote whose `?quote=` deep link we follow. It belongs to client
// 100 "Acme Co" and carries the email/phone the matcher falls back to. The
// phone is deliberately formatted so the last-10-digit normalization matters.
const SIGNED_QUOTE = {
  id: 77,
  clientId: 100,
  clientName: "Acme Co",
  clientEmail: "owner@acme.com",
  clientPhone: "(617) 555-1234",
  status: "published",
  title: "Driveway",
  total: 5000,
  lineItems: [{ description: "Concrete", amount: 5000 }],
  createdAt: "2026-05-10T00:00:00.000Z",
};

// A lead that should NOT match any tier — different client id, email, phone.
const NON_MATCH_LEAD = {
  id: 90,
  firstName: "Unrelated",
  lastName: "Person",
  email: "someone@other.com",
  phone: "555-9999",
  convertedToClientId: 999,
  stage: "new",
  createdAt: "2026-05-09T00:00:00.000Z",
};

function mockFetchWithEstimates(leads: unknown[], estimates: unknown[]) {
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input.toString();
    const body = url.includes("/api/leads")
      ? leads
      : url.includes("/api/estimates")
        ? estimates
        : [];
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  });
  (globalThis as { fetch: typeof fetch }).fetch = fetchMock as unknown as typeof fetch;
}

function renderWithQuoteDeepLink(quoteId: number) {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false, gcTime: 0, refetchOnWindowFocus: false },
      mutations: { retry: false },
    },
  });
  const memory = memoryLocation({
    path: "/estimates",
    searchPath: `quote=${quoteId}`,
    record: true,
  });
  const utils = render(
    <QueryClientProvider client={queryClient}>
      <LanguageProvider>
        <Router hook={memory.hook as unknown as Parameters<typeof Router>[0]["hook"]}>
          <Estimates />
        </Router>
      </LanguageProvider>
    </QueryClientProvider>,
  );
  return { ...utils, memory };
}

function visibleLeadRowIds(): string[] {
  return Array.from(
    document.querySelectorAll<HTMLElement>('[data-testid^="row-lead-"]'),
  ).map((el) => el.getAttribute("data-testid") || "");
}

describe("Estimates — signed-quote lead picker filter", () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it("matches by convertedToClientId (tier 1) and hides non-matching leads", async () => {
    // Matches only via client id — its email/phone deliberately disagree with
    // the quote's, so passing this test proves tier 1 is doing the work.
    const matchLead = {
      id: 10,
      firstName: "ById",
      lastName: "Match",
      email: "different@nowhere.com",
      phone: "555-0000",
      convertedToClientId: 100,
      stage: "new",
      createdAt: "2026-05-08T00:00:00.000Z",
    };
    mockFetchWithEstimates([matchLead, NON_MATCH_LEAD], [SIGNED_QUOTE]);
    renderWithQuoteDeepLink(SIGNED_QUOTE.id);

    await waitFor(() =>
      expect(screen.getByTestId("lead-client-filter-banner")).toBeInTheDocument(),
    );
    await waitFor(() =>
      expect(screen.getByTestId("row-lead-10")).toBeInTheDocument(),
    );
    expect(visibleLeadRowIds()).toEqual(["row-lead-10"]);
    expect(screen.queryByTestId("row-lead-90")).not.toBeInTheDocument();
    // Banner names the client the list is scoped to.
    expect(screen.getByTestId("lead-client-filter-banner")).toHaveTextContent(
      "Acme Co",
    );
  });

  it("matches by normalized email (tier 2), ignoring case and whitespace", async () => {
    // No client-id link and a non-matching phone — only the (case/whitespace
    // insensitive) email lines up with the quote.
    const matchLead = {
      id: 20,
      firstName: "ByEmail",
      lastName: "Match",
      email: "  OWNER@Acme.com  ",
      phone: "555-1111",
      convertedToClientId: null,
      stage: "new",
      createdAt: "2026-05-07T00:00:00.000Z",
    };
    mockFetchWithEstimates([matchLead, NON_MATCH_LEAD], [SIGNED_QUOTE]);
    renderWithQuoteDeepLink(SIGNED_QUOTE.id);

    await waitFor(() =>
      expect(screen.getByTestId("row-lead-20")).toBeInTheDocument(),
    );
    expect(visibleLeadRowIds()).toEqual(["row-lead-20"]);
    expect(screen.queryByTestId("row-lead-90")).not.toBeInTheDocument();
  });

  it("matches by normalized phone last-10-digits (tier 3)", async () => {
    // No client-id link and a non-matching email — only the phone matches, and
    // only once the country code / formatting is stripped to the last 10 digits.
    const matchLead = {
      id: 30,
      firstName: "ByPhone",
      lastName: "Match",
      email: "nomatch@elsewhere.com",
      phone: "+1 (617) 555-1234",
      convertedToClientId: null,
      stage: "new",
      createdAt: "2026-05-06T00:00:00.000Z",
    };
    mockFetchWithEstimates([matchLead, NON_MATCH_LEAD], [SIGNED_QUOTE]);
    renderWithQuoteDeepLink(SIGNED_QUOTE.id);

    await waitFor(() =>
      expect(screen.getByTestId("row-lead-30")).toBeInTheDocument(),
    );
    expect(visibleLeadRowIds()).toEqual(["row-lead-30"]);
    expect(screen.queryByTestId("row-lead-90")).not.toBeInTheDocument();
  });

  it("strips the ?quote param from the URL once the filter is applied", async () => {
    const matchLead = {
      id: 40,
      firstName: "ById",
      lastName: "Match",
      email: "owner@acme.com",
      phone: "(617) 555-1234",
      convertedToClientId: 100,
      stage: "new",
      createdAt: "2026-05-05T00:00:00.000Z",
    };
    mockFetchWithEstimates([matchLead], [SIGNED_QUOTE]);
    const { memory } = renderWithQuoteDeepLink(SIGNED_QUOTE.id);

    await waitFor(() =>
      expect(screen.getByTestId("lead-client-filter-banner")).toBeInTheDocument(),
    );
    // The deep-link effect replaces the URL with a bare /estimates so a refresh
    // or back-navigation doesn't re-trigger the filter.
    await waitFor(() =>
      expect(memory.history?.[memory.history.length - 1]).toBe("/estimates"),
    );
    expect(memory.history?.some((p) => p.includes("quote="))).toBe(false);
  });

  it("'Show all leads' clears the filter and restores the full list", async () => {
    const matchLead = {
      id: 50,
      firstName: "ById",
      lastName: "Match",
      email: "different@nowhere.com",
      phone: "555-0000",
      convertedToClientId: 100,
      stage: "new",
      createdAt: "2026-05-04T00:00:00.000Z",
    };
    mockFetchWithEstimates([matchLead, NON_MATCH_LEAD], [SIGNED_QUOTE]);
    renderWithQuoteDeepLink(SIGNED_QUOTE.id);

    // Filter applied: only the matching lead shows.
    await waitFor(() =>
      expect(screen.getByTestId("button-clear-client-filter")).toBeInTheDocument(),
    );
    expect(visibleLeadRowIds()).toEqual(["row-lead-50"]);

    fireEvent.click(screen.getByTestId("button-clear-client-filter"));

    // Banner gone and the previously-hidden lead is back.
    await waitFor(() =>
      expect(
        screen.queryByTestId("lead-client-filter-banner"),
      ).not.toBeInTheDocument(),
    );
    expect(screen.getByTestId("row-lead-90")).toBeInTheDocument();
    expect(visibleLeadRowIds().sort()).toEqual(["row-lead-50", "row-lead-90"]);
  });
});
