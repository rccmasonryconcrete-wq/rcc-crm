import { describe, it, expect, afterEach, vi, beforeEach } from "vitest";
import { cleanup, render, screen, waitFor, fireEvent } from "@testing-library/react";
import "@testing-library/jest-dom/vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

// ── toast spy ────────────────────────────────────────────────────────────────
const toastSpy = vi.hoisted(() => vi.fn());
vi.mock("@/hooks/use-toast", () => ({
  useToast: () => ({ toast: toastSpy, dismiss: vi.fn(), toasts: [] }),
}));

// ── @workspace/api-client-react module-scope stable stubs ───────────────────
// We keep mutable state objects that tests can configure before each render.
// All hook functions are stable references declared in vi.hoisted so they are
// available when vi.mock factory runs.

const listState = vi.hoisted(() => ({
  data: undefined as import("@workspace/api-client-react").AdminJobRequest[] | undefined,
  isLoading: false,
  isError: false,
  refetch: vi.fn(),
}));

const acceptMutateFn = vi.hoisted(() => vi.fn());
const denyMutateFn = vi.hoisted(() => vi.fn());

const queryKeyValue = vi.hoisted(() => ["/api/job-requests"] as const);

vi.mock("@workspace/api-client-react", () => ({
  useListJobRequests: () => ({
    data: listState.data,
    isLoading: listState.isLoading,
    isError: listState.isError,
    refetch: listState.refetch,
  }),
  getListJobRequestsQueryKey: () => queryKeyValue,
  useAcceptJobRequest: () => ({ mutate: acceptMutateFn }),
  useDenyJobRequest: () => ({ mutate: denyMutateFn }),
}));

import JobRequests from "./job-requests";
import { LanguageProvider } from "@/lib/i18n";
import type { AdminJobRequest } from "@workspace/api-client-react";

// ── helpers ──────────────────────────────────────────────────────────────────

function makeRequest(overrides: Partial<AdminJobRequest> = {}): AdminJobRequest {
  return {
    id: 1,
    jobId: 10,
    jobTitle: "Brick Repair",
    workerId: 5,
    workerName: "Alice Worker",
    pricingChoice: "company_pricing",
    ownBidAmount: null,
    status: "pending",
    decidedAt: null,
    createdAt: "2026-06-01T00:00:00.000Z",
    city: "Chicago",
    state: "IL",
    startDate: null,
    ...overrides,
  };
}

function renderPage() {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false, gcTime: 0, refetchOnWindowFocus: false },
      mutations: { retry: false },
    },
  });
  return {
    queryClient,
    ...render(
      <QueryClientProvider client={queryClient}>
        <LanguageProvider>
          <JobRequests />
        </LanguageProvider>
      </QueryClientProvider>,
    ),
  };
}

// ── reset between tests ───────────────────────────────────────────────────────
beforeEach(() => {
  listState.data = undefined;
  listState.isLoading = false;
  listState.isError = false;
  listState.refetch.mockReset();
  acceptMutateFn.mockReset();
  denyMutateFn.mockReset();
  toastSpy.mockReset();
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

// ── loading state ─────────────────────────────────────────────────────────────
describe("JobRequests — loading state", () => {
  it("shows a spinner while data is loading", () => {
    listState.isLoading = true;
    listState.data = undefined;
    renderPage();
    // The page renders a Spinner (svg role="img" or a div with animate-spin).
    // We can reliably check the page header is present and no table/card shown.
    expect(screen.getByText("Job Requests")).toBeInTheDocument();
    expect(screen.queryByRole("table")).not.toBeInTheDocument();
    expect(screen.queryByText("Brick Repair")).not.toBeInTheDocument();
  });
});

// ── empty state ───────────────────────────────────────────────────────────────
describe("JobRequests — empty state", () => {
  it("shows empty message when requests array is empty", () => {
    listState.data = [];
    renderPage();
    expect(screen.getByText("No job requests")).toBeInTheDocument();
    expect(screen.queryByRole("table")).not.toBeInTheDocument();
  });
});

// ── error state ───────────────────────────────────────────────────────────────
describe("JobRequests — error state", () => {
  it("shows load-failed message and retry button", () => {
    listState.isError = true;
    listState.data = undefined;
    renderPage();
    expect(screen.getByText("Couldn't load job requests.")).toBeInTheDocument();
    const retryBtn = screen.getByRole("button", { name: /try again/i });
    expect(retryBtn).toBeInTheDocument();
    fireEvent.click(retryBtn);
    expect(listState.refetch).toHaveBeenCalledTimes(1);
  });
});

// ── pending row ───────────────────────────────────────────────────────────────
describe("JobRequests — pending row", () => {
  it("shows worker name, job title, company pricing choice, and action buttons", () => {
    listState.data = [makeRequest({ pricingChoice: "company_pricing" })];
    renderPage();
    expect(screen.getAllByText("Alice Worker").length).toBeGreaterThan(0);
    expect(screen.getAllByText("Brick Repair").length).toBeGreaterThan(0);
    expect(screen.getAllByText("Price it for me").length).toBeGreaterThan(0);
    expect(screen.getAllByRole("button", { name: /accept/i }).length).toBeGreaterThan(0);
    expect(screen.getAllByRole("button", { name: /deny/i }).length).toBeGreaterThan(0);
  });

  it("shows own-bid amount for own_bid pricing choice", () => {
    listState.data = [
      makeRequest({ pricingChoice: "own_bid", ownBidAmount: 1500 }),
    ];
    renderPage();
    // The i18n key formats as "Bid: $1,500.00"
    expect(screen.getAllByText(/Bid:.*1[,.]?500/i).length).toBeGreaterThan(0);
  });

  it("shows Pending status badge", () => {
    listState.data = [makeRequest({ status: "pending" })];
    renderPage();
    expect(screen.getAllByText("Pending").length).toBeGreaterThan(0);
  });
});

// ── accepted / denied rows ────────────────────────────────────────────────────
describe("JobRequests — accepted/denied rows show status, no action buttons", () => {
  it("accepted row shows Accepted badge and no Accept/Deny buttons", () => {
    listState.data = [
      makeRequest({ status: "accepted", decidedAt: "2026-06-02T00:00:00.000Z" }),
    ];
    renderPage();
    expect(screen.getAllByText("Accepted").length).toBeGreaterThan(0);
    // In the desktop table the ActionButtons component returns null for non-pending.
    // In mobile the ActionButtons block is gated by status === "pending".
    expect(screen.queryByRole("button", { name: /accept/i })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /deny/i })).not.toBeInTheDocument();
  });

  it("denied row shows Denied badge and no Accept/Deny buttons", () => {
    listState.data = [
      makeRequest({ status: "denied", decidedAt: "2026-06-02T00:00:00.000Z" }),
    ];
    renderPage();
    expect(screen.getAllByText("Denied").length).toBeGreaterThan(0);
    expect(screen.queryByRole("button", { name: /accept/i })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /deny/i })).not.toBeInTheDocument();
  });
});

// ── accept action ─────────────────────────────────────────────────────────────
describe("JobRequests — accept action", () => {
  it("invokes acceptMutation.mutate with { requestId } and shows success toast, invalidates list", async () => {
    const req = makeRequest({ id: 42, status: "pending", workerName: "Bob Mason" });
    listState.data = [req];

    // Simulate a successful mutation by capturing the onSuccess callback and calling it.
    acceptMutateFn.mockImplementation(
      (_vars: { requestId: number }, callbacks?: { onSuccess?: () => void; onSettled?: () => void }) => {
        callbacks?.onSuccess?.();
        callbacks?.onSettled?.();
      },
    );

    const { queryClient } = renderPage();
    const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries");

    // Click the Accept button (desktop table has one; click the first)
    const acceptBtns = screen.getAllByRole("button", { name: /accept/i });
    fireEvent.click(acceptBtns[0]);

    // mutate called with correct requestId
    expect(acceptMutateFn).toHaveBeenCalledWith(
      { requestId: 42 },
      expect.any(Object),
    );

    // Success toast shown
    await waitFor(() => {
      expect(toastSpy).toHaveBeenCalledWith(
        expect.objectContaining({ title: "Request accepted" }),
      );
    });

    // Query cache invalidated
    expect(invalidateSpy).toHaveBeenCalledWith(
      expect.objectContaining({ queryKey: queryKeyValue }),
    );
  });
});

// ── deny action ───────────────────────────────────────────────────────────────
describe("JobRequests — deny action", () => {
  it("invokes denyMutation.mutate with { requestId } and shows success toast, invalidates list", async () => {
    const req = makeRequest({ id: 99, status: "pending" });
    listState.data = [req];

    denyMutateFn.mockImplementation(
      (_vars: { requestId: number }, callbacks?: { onSuccess?: () => void; onSettled?: () => void }) => {
        callbacks?.onSuccess?.();
        callbacks?.onSettled?.();
      },
    );

    const { queryClient } = renderPage();
    const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries");

    const denyBtns = screen.getAllByRole("button", { name: /deny/i });
    fireEvent.click(denyBtns[0]);

    expect(denyMutateFn).toHaveBeenCalledWith(
      { requestId: 99 },
      expect.any(Object),
    );

    await waitFor(() => {
      expect(toastSpy).toHaveBeenCalledWith(
        expect.objectContaining({ title: "Request denied" }),
      );
    });

    expect(invalidateSpy).toHaveBeenCalledWith(
      expect.objectContaining({ queryKey: queryKeyValue }),
    );
  });
});

// ── mobile markup present ─────────────────────────────────────────────────────
describe("JobRequests — mobile markup", () => {
  it("renders the md:hidden mobile card container in the DOM", () => {
    listState.data = [makeRequest()];
    const { container } = renderPage();
    // The mobile view is inside a div.md:hidden — verify it's in the DOM even
    // if CSS hides it visually. Tailwind class "md:hidden" is on the container.
    const mobileContainer = container.querySelector(".md\\:hidden");
    expect(mobileContainer).toBeInTheDocument();
    // And the desktop container .hidden.md:block is also present
    const desktopContainer = container.querySelector(".hidden.md\\:block");
    expect(desktopContainer).toBeInTheDocument();
  });
});
