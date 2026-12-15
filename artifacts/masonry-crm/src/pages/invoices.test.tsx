import { describe, it, expect, afterEach, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import "@testing-library/jest-dom/vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Router } from "wouter";
import { memoryLocation } from "wouter/memory-location";

const toastSpy = vi.hoisted(() => vi.fn());
vi.mock("@/hooks/use-toast", () => ({
  useToast: () => ({ toast: toastSpy, dismiss: vi.fn(), toasts: [] }),
}));

import Invoices from "./invoices";
import { LanguageProvider } from "@/lib/i18n";

// Build an invoice whose createdAt is `daysOld` days before now, so the
// aging assertions never rot as real time passes.
function makeInvoice(id: number, status: string, daysOld: number) {
  const d = new Date(Date.now() - daysOld * 86_400_000).toISOString();
  return {
    id,
    invoiceNumber: `INV-00${id}`,
    clientId: id,
    clientName: `Client ${id}`,
    title: `Invoice ${id}`,
    status,
    subtotal: "100.00",
    taxRate: "0.0000",
    taxAmount: "0.00",
    total: "100.00",
    amountPaid: status === "paid" ? "100.00" : "0.00",
    balance: status === "paid" ? "0.00" : "100.00",
    notes: null,
    lineItems: [],
    dueDate: null,
    paidDate: null,
    contractorPaidOut: false,
    paymentScheduleType: null,
    paymentMilestones: null,
    attachments: [],
    createdAt: d,
    updatedAt: d,
  };
}

function mockFetch(invoices: unknown[]) {
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input.toString();
    if (/\/api\/invoices(\?|$)/.test(url)) {
      return new Response(JSON.stringify(invoices), {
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
}

function renderInvoicesPage() {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false, gcTime: 0, refetchOnWindowFocus: false },
      mutations: { retry: false },
    },
  });
  const memory = memoryLocation({ path: "/invoices" });
  return render(
    <QueryClientProvider client={queryClient}>
      <LanguageProvider>
        <Router hook={memory.hook as unknown as Parameters<typeof Router>[0]["hook"]}>
          <Invoices />
        </Router>
      </LanguageProvider>
    </QueryClientProvider>,
  );
}

describe("Invoices — traffic-light aging (same concept as RTP leads)", () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it("turns an unpaid invoice red with an URGENT banner after 3+ days", async () => {
    mockFetch([makeInvoice(1, "sent", 4)]);
    renderInvoicesPage();

    const card = await screen.findByTestId("button-open-invoice-folder-1");
    expect(card).toHaveAttribute("data-urgency", "red");

    const banner = screen.getByTestId("banner-invoice-urgent-1");
    expect(banner).toHaveTextContent("Urgent — open for 4 days");
  });

  it("keeps a fresh unpaid invoice green with no banner", async () => {
    mockFetch([makeInvoice(2, "sent", 0)]);
    renderInvoicesPage();

    const card = await screen.findByTestId("button-open-invoice-folder-2");
    expect(card).toHaveAttribute("data-urgency", "green");
    expect(screen.queryByTestId("banner-invoice-urgent-2")).not.toBeInTheDocument();
  });

  it("applies the aging timer to drafts too — a stalled draft goes red", async () => {
    mockFetch([makeInvoice(3, "draft", 5)]);
    renderInvoicesPage();

    const card = await screen.findByTestId("button-open-invoice-folder-3");
    expect(card).toHaveAttribute("data-urgency", "red");
    expect(screen.getByTestId("banner-invoice-urgent-3")).toBeInTheDocument();
  });

  it("never marks a paid invoice urgent, no matter how old", async () => {
    mockFetch([makeInvoice(4, "paid", 30)]);
    renderInvoicesPage();

    const card = await screen.findByTestId("button-open-invoice-folder-4");
    expect(card).not.toHaveAttribute("data-urgency");
    expect(screen.queryByTestId("banner-invoice-urgent-4")).not.toBeInTheDocument();
  });

  it("treats an invalid createdAt as brand new (green), never a NaN-days red banner", async () => {
    const bad = { ...makeInvoice(5, "sent", 0), createdAt: "not-a-date", updatedAt: "not-a-date" };
    mockFetch([bad]);
    renderInvoicesPage();

    const card = await screen.findByTestId("button-open-invoice-folder-5");
    expect(card).toHaveAttribute("data-urgency", "green");
    expect(screen.queryByTestId("banner-invoice-urgent-5")).not.toBeInTheDocument();
  });
});

describe("Invoices — 'Awaiting contractor payout' badge", () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
    localStorage.removeItem("rcc-lang");
  });

  it("shows the badge on a paid, not-paid-out invoice in the active view (EN)", async () => {
    mockFetch([{ ...makeInvoice(10, "paid", 1), contractorPaidOut: false }]);
    renderInvoicesPage();

    const badge = await screen.findByTestId("badge-awaiting-payout-10");
    // Note: not toBeVisible() — the framer-motion page fade-in can leave
    // opacity at 0 in jsdom (no animation frames), which jest-dom treats
    // as invisible even though the badge is rendered.
    expect(badge).toBeInTheDocument();
    await waitFor(() => expect(badge).toHaveTextContent("Awaiting contractor payout"));
    // Still in the active view — the invoice card itself is rendered without
    // toggling the archived filter.
    expect(screen.getByTestId("button-open-invoice-folder-10")).toBeInTheDocument();
  });

  it("renders the Spanish label when the language is set to es", async () => {
    localStorage.setItem("rcc-lang", "es");
    mockFetch([{ ...makeInvoice(11, "paid", 1), contractorPaidOut: false }]);
    renderInvoicesPage();

    const badge = await screen.findByTestId("badge-awaiting-payout-11");
    expect(badge).toHaveTextContent("Pago al contratista pendiente");
  });

  it("does not show the badge for non-paid invoices", async () => {
    mockFetch([
      { ...makeInvoice(12, "sent", 1), contractorPaidOut: false },
      { ...makeInvoice(13, "draft", 1), contractorPaidOut: false },
      { ...makeInvoice(14, "partial", 1), contractorPaidOut: false },
    ]);
    renderInvoicesPage();

    await screen.findByTestId("button-open-invoice-folder-12");
    expect(screen.queryByTestId("badge-awaiting-payout-12")).not.toBeInTheDocument();
    expect(screen.queryByTestId("badge-awaiting-payout-13")).not.toBeInTheDocument();
    expect(screen.queryByTestId("badge-awaiting-payout-14")).not.toBeInTheDocument();
  });

  it("clears — a paid + contractorPaidOut invoice archives and shows no badge in either view", async () => {
    mockFetch([
      { ...makeInvoice(15, "paid", 1), contractorPaidOut: true },
      // A second, active invoice so the active view has content.
      { ...makeInvoice(16, "sent", 0), contractorPaidOut: false },
    ]);
    renderInvoicesPage();

    // Active view: archived invoice is gone entirely (badge included).
    await screen.findByTestId("button-open-invoice-folder-16");
    expect(screen.queryByTestId("button-open-invoice-folder-15")).not.toBeInTheDocument();
    expect(screen.queryByTestId("badge-awaiting-payout-15")).not.toBeInTheDocument();

    // Archived view: the invoice card renders, but still without the badge.
    fireEvent.click(screen.getByTestId("button-toggle-archived"));
    await screen.findByTestId("button-open-invoice-folder-15");
    expect(screen.queryByTestId("badge-awaiting-payout-15")).not.toBeInTheDocument();
  });
});
