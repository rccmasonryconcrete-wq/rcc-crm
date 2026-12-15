import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import "@testing-library/jest-dom/vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Router, Route } from "wouter";
import { memoryLocation } from "wouter/memory-location";

const toastSpy = vi.hoisted(() => vi.fn());
vi.mock("@/hooks/use-toast", () => ({
  useToast: () => ({ toast: toastSpy, dismiss: vi.fn(), toasts: [] }),
}));

const openServerDocSpy = vi.hoisted(() =>
  vi.fn(async (_args: { url: string }) => ({ ok: true })),
);
vi.mock("@/lib/open-server-doc", () => ({
  openServerDoc: openServerDocSpy,
}));

import WorkerJobFolder from "./worker-job-folder";
import { LanguageProvider } from "@/lib/i18n";

function makeFolder(overrides: Record<string, unknown> = {}) {
  return {
    job: {
      id: 7,
      title: "Patio install",
      clientName: "Ana García",
      clientEmail: "ana@example.com",
      clientPhone: "555-0101",
      jobType: "concrete",
      status: "active",
      description: "Pour the back patio",
      address: "123 Main St",
      city: "Chicago",
      state: "IL",
      squareFootage: 400,
      concreteDepth: 4,
      concreteMix: "5-bag",
      estimatedYards: 12,
      phase: "pour",
      startDate: "2026-08-12",
      endDate: null,
      permitNeeded: true,
      permitCompletedAt: null,
      createdAt: "2026-07-01T00:00:00.000Z",
      updatedAt: "2026-08-01T12:00:00.000Z",
    },
    lead: {
      id: 1,
      rccNumber: "RCC-1001",
      company: null,
      address: "123 Main St",
      phone: "555-0101",
      email: "ana@example.com",
      projectedStartDate: "2026-08-10",
    },
    documents: [
      {
        id: 101,
        jobId: 7,
        objectPath: null,
        driveFileId: "drive-101",
        fileName: "permit-101.pdf",
        fileType: "application/pdf",
        category: "permit",
        notes: null,
        createdAt: "2026-07-15T00:00:00.000Z",
      },
      {
        // Legacy object-storage-only file: workers can't open these.
        id: 102,
        jobId: 7,
        objectPath: "/objects/docs/legacy.pdf",
        driveFileId: null,
        fileName: "legacy.pdf",
        fileType: "application/pdf",
        category: "general",
        notes: null,
        createdAt: "2026-07-16T00:00:00.000Z",
      },
    ],
    photos: [
      {
        id: 201,
        jobId: 7,
        workerId: 11,
        workerName: "Sam Worker",
        objectPath: null,
        driveFileId: "drive-photo-1",
        caption: "Formwork",
        visibleToClient: true,
        createdAt: "2026-07-20T00:00:00.000Z",
      },
    ],
    isPrimary: true,
    myPayout: 610,
    updatedAt: "2026-08-01T12:00:00.000Z",
    ...overrides,
  };
}

function mockFetch(folder: unknown, status = 200) {
  const fetchMock = vi.fn(async () => {
    return new Response(JSON.stringify(folder), {
      status,
      headers: { "Content-Type": "application/json" },
    });
  });
  (globalThis as { fetch: typeof fetch }).fetch = fetchMock as unknown as typeof fetch;
  return fetchMock;
}

function renderPage() {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false, gcTime: 0, refetchOnWindowFocus: false },
      mutations: { retry: false },
    },
  });
  const memory = memoryLocation({ path: "/worker-portal/my-jobs/7" });
  return {
    memory,
    ...render(
      <QueryClientProvider client={queryClient}>
        <LanguageProvider>
          <Router hook={memory.hook as unknown as Parameters<typeof Router>[0]["hook"]}>
            <Route path="/worker-portal/my-jobs/:jobId" component={WorkerJobFolder} />
          </Router>
        </LanguageProvider>
      </QueryClientProvider>,
    ),
  };
}

describe("Worker job folder page", () => {
  beforeEach(() => {
    localStorage.setItem("workerToken", "worker-token-123");
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
    localStorage.clear();
  });

  it("renders the folder sections with the worker's payout as the only money", async () => {
    mockFetch(makeFolder());
    renderPage();

    await waitFor(() => expect(screen.getByTestId("text-folder-title")).toBeInTheDocument());

    expect(screen.getByTestId("text-folder-title")).toHaveTextContent("Ana García");
    expect(screen.getByTestId("badge-folder-status")).toHaveTextContent("Active");

    // Payout card (primary) — and no other dollar figure on the page.
    expect(screen.getByTestId("text-my-payout")).toHaveTextContent("$610.00");
    const dollarAmounts = (document.body.textContent ?? "").match(/\$[\d,.]+/g) ?? [];
    expect(dollarAmounts).toEqual(["$610.00"]);

    // Permit card shows pending status.
    expect(screen.getByTestId("card-permit")).toBeInTheDocument();
    expect(screen.getByText("Pending")).toBeInTheDocument();

    // Documents: drive-backed file gets a View button, legacy object-path
    // file shows the unavailable note instead.
    expect(screen.getByTestId("button-view-doc-101")).toBeInTheDocument();
    expect(screen.queryByTestId("button-view-doc-102")).not.toBeInTheDocument();
    expect(screen.getByText("Can't open here")).toBeInTheDocument();

    // Photos grid.
    expect(screen.getByTestId("tile-photo-201")).toBeInTheDocument();

    // Back navigation to My Jobs.
    expect(screen.getByTestId("link-back-my-jobs")).toHaveAttribute(
      "href",
      "/worker-portal/my-jobs",
    );
  });

  it("opens documents through the in-context blob helper (no raw new-tab link)", async () => {
    mockFetch(makeFolder());
    renderPage();

    await waitFor(() => expect(screen.getByTestId("button-view-doc-101")).toBeInTheDocument());
    screen.getByTestId("button-view-doc-101").click();

    await waitFor(() => expect(openServerDocSpy).toHaveBeenCalled());
    const arg = openServerDocSpy.mock.calls[0][0];
    expect(arg.url).toContain("/api/drive/files/drive-101");
    expect(arg.url).toContain("token=worker-token-123");
  });

  it("hides the payout card entirely for co-assigned (non-primary) workers", async () => {
    mockFetch(makeFolder({ isPrimary: false, myPayout: null }));
    renderPage();

    await waitFor(() => expect(screen.getByTestId("text-folder-title")).toBeInTheDocument());
    expect(screen.queryByTestId("card-my-payout")).not.toBeInTheDocument();
    expect(screen.queryByText(/\$/)).not.toBeInTheDocument();
  });
});
