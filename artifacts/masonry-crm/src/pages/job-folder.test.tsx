import { describe, it, expect, afterEach, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import "@testing-library/jest-dom/vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Router } from "wouter";
import { memoryLocation } from "wouter/memory-location";

vi.mock("@/hooks/use-toast", () => ({
  useToast: () => ({ toast: vi.fn(), dismiss: vi.fn(), toasts: [] }),
}));

import JobFolder from "./job-folder";
import { LanguageProvider } from "@/lib/i18n";

const JOB_ID = 5;
const LEAD_ID = 42;

function makeFolder(overrides: {
  status?: string;
  withLead?: boolean;
  documents?: unknown[];
} = {}) {
  const status = overrides.status ?? "scheduled";
  const withLead = overrides.withLead ?? true;
  const updatedAt = "2026-05-10T00:00:00.000Z";
  return {
    job: {
      id: JOB_ID,
      title: "Backyard Patio",
      clientId: 7,
      clientName: "Acme Co",
      clientEmail: "acme@example.com",
      clientPhone: "555-1212",
      jobType: "concrete",
      status,
      description: "Pour a patio",
      address: "1 Main St",
      city: "Townsville",
      state: "CA",
      squareFootage: 400,
      concreteDepth: 4,
      concreteMix: "standard",
      phase: "prep",
      totalValue: 10000,
      startDate: null,
      endDate: null,
      permitNeeded: false,
      permitCompletedAt: null,
      createdAt: updatedAt,
      updatedAt,
    },
    lead: withLead
      ? {
          id: LEAD_ID,
          rccNumber: "RCC-100",
          company: "Acme Co",
          address: "1 Main St",
          phone: "555-1212",
          email: "acme@example.com",
          estimatedValue: 10000,
          projectedStartDate: null,
          assignedWorkerId: null,
        }
      : null,
    estimateId: null,
    documents: overrides.documents ?? [],
    photos: [],
    sub: { payoutBase: null, payout: null },
    updatedAt,
  };
}

interface RecordedRequest {
  url: string;
  method: string;
  body: unknown;
}

function mockFetch(folder: unknown) {
  const requests: RecordedRequest[] = [];
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    const method = (init?.method ?? "GET").toUpperCase();
    let body: unknown = undefined;
    if (typeof init?.body === "string") {
      try {
        body = JSON.parse(init.body);
      } catch {
        body = init.body;
      }
    }
    if (method !== "GET") requests.push({ url, method, body });

    const json = (data: unknown, status = 200) =>
      new Response(JSON.stringify(data), {
        status,
        headers: { "Content-Type": "application/json" },
      });

    if (url.includes("/folder")) return json(folder);
    if (url.includes("/api/storage/objects/")) {
      return new Response(new Blob(["fake-image-bytes"], { type: "image/jpeg" }), {
        status: 200,
        headers: { "Content-Type": "image/jpeg" },
      });
    }
    if (method === "PUT" && /\/api\/leads\/\d+/.test(url)) {
      return json({ id: LEAD_ID, stage: "completed", updatedAt: "2026-05-11T00:00:00.000Z" });
    }
    if (method === "PUT" && /\/api\/jobs\/\d+/.test(url)) {
      return json({ id: JOB_ID, status: "completed", updatedAt: "2026-05-11T00:00:00.000Z" });
    }
    return json([]);
  });
  (globalThis as { fetch: typeof fetch }).fetch = fetchMock as unknown as typeof fetch;
  return requests;
}

function renderFolder(initialPath?: string) {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false, gcTime: 0, refetchOnWindowFocus: false },
      mutations: { retry: false },
    },
  });
  const memory = memoryLocation({ path: initialPath ?? `/jobs/${JOB_ID}/folder`, record: true });
  const utils = render(
    <QueryClientProvider client={queryClient}>
      <LanguageProvider>
        <Router hook={memory.hook as unknown as Parameters<typeof Router>[0]["hook"]}>
          <JobFolder />
        </Router>
      </LanguageProvider>
    </QueryClientProvider>,
  );
  return { ...utils, memory };
}

async function openAndConfirm() {
  const completeBtn = await screen.findByTestId("button-complete-job");
  act(() => {
    fireEvent.click(completeBtn);
  });
  const dialog = await screen.findByRole("alertdialog");
  const confirmBtn = within(dialog).getByRole("button", { name: /complete job/i });
  act(() => {
    fireEvent.click(confirmBtn);
  });
}

const PLAT_DOC = {
  id: 91,
  objectPath: "/uploads/plat-91.jpg",
  driveFileId: null,
  fileName: "plat-91.jpg",
  fileType: "image/jpeg",
  category: "plat-of-survey",
  notes: null,
  createdAt: "2026-05-10T00:00:00.000Z",
};

describe("JobFolder — certified payroll preview", () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
    vi.unstubAllGlobals();
  });

  it("shows straight-time hours from the assembled row (straightHours binding)", async () => {
    mockFetch(makeFolder());
    // Layer certified-payroll responses over the base mock.
    const baseFetch = globalThis.fetch;
    (globalThis as { fetch: typeof fetch }).fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const json = (data: unknown) =>
        new Response(JSON.stringify(data), { status: 200, headers: { "Content-Type": "application/json" } });
      if (url.includes("/certified-payroll/preview")) {
        return json({
          report: {
            weekStart: "2026-08-02",
            weekEnding: "2026-08-08",
            totalGrossThisProject: 1425,
            rows: [{
              workerName: "Sam Mason",
              classification: "Bricklayer",
              straightHours: 40,
              overtimeHours: 5,
              grossThisProject: 1425,
            }],
          },
          warnings: [],
        });
      }
      if (url.includes("/certified-payroll")) {
        return json({
          settings: {
            certifiedPayrollEnabled: true,
            cpProjectName: "Village Hall",
            cpContractNumber: "C-1",
            cpAwardingAgency: "IDOT",
          },
          classifications: [],
          reports: [],
        });
      }
      return baseFetch(input, init);
    }) as typeof fetch;

    renderFolder();

    const weekInput = await screen.findByTestId("input-cp-week-start");
    act(() => {
      fireEvent.change(weekInput, { target: { value: "2026-08-02" } });
    });
    const previewBtn = screen.getByTestId("button-cp-preview");
    await waitFor(() => expect(previewBtn).not.toBeDisabled());
    act(() => {
      fireEvent.click(previewBtn);
    });

    const row = await screen.findByTestId("row-cp-preview-0");
    const cells = within(row).getAllByRole("cell");
    // name, classification, straight, overtime, gross — the straight-time
    // column must render the API's straightHours value, not blank.
    expect(cells[2]).toHaveTextContent("40");
    expect(cells[3]).toHaveTextContent("5");
  });
});

describe("JobFolder — certified payroll warning acknowledgment", () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
    vi.unstubAllGlobals();
  });

  const BLOCKED_409 = {
    error: "This week has unresolved compliance warnings. Resolve them or acknowledge to generate anyway.",
    code: "warnings_ack_required",
    warnings: [{ code: "week_not_approved", workerId: 11, workerName: "Sam Mason" }],
    blockingWarnings: [{ code: "week_not_approved", workerId: 11, workerName: "Sam Mason" }],
  };

  function mockCpFetch(opts: { reports?: unknown[] } = {}) {
    const requests = mockFetch(makeFolder());
    const baseFetch = globalThis.fetch;
    (globalThis as { fetch: typeof fetch }).fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = (init?.method ?? "GET").toUpperCase();
      const json = (data: unknown, status = 200) =>
        new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });
      if (method === "POST" && url.includes("/certified-payroll/reports")) {
        requests.push({ url, method, body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined });
        const body = typeof init?.body === "string" ? (JSON.parse(init.body) as { acknowledgeWarnings?: boolean }) : {};
        // Server gate: blocked until explicitly acknowledged.
        if (!body.acknowledgeWarnings) return json(BLOCKED_409, 409);
        return json({ report: { id: 501, payrollNumber: 1 }, warnings: BLOCKED_409.warnings }, 201);
      }
      if (url.includes("/certified-payroll")) {
        return json({
          settings: { certifiedPayrollEnabled: true, cpProjectName: "Village Hall", cpContractNumber: "C-1", cpAwardingAgency: "IDOT" },
          classifications: [],
          reports: opts.reports ?? [],
        });
      }
      return baseFetch(input, init);
    }) as typeof fetch;
    return requests;
  }

  async function pickWeekAndGenerate() {
    const weekInput = await screen.findByTestId("input-cp-week-start");
    act(() => {
      fireEvent.change(weekInput, { target: { value: "2026-08-02" } });
    });
    const generateBtn = screen.getByTestId("button-cp-generate");
    await waitFor(() => expect(generateBtn).not.toBeDisabled());
    act(() => {
      fireEvent.click(generateBtn);
    });
  }

  it("blocks generation on a 409 ack-required response and shows the warnings in a confirm dialog", async () => {
    const requests = mockCpFetch();
    renderFolder();
    await pickWeekAndGenerate();

    // Dialog appears with the blocking warning listed.
    const warning = await screen.findByTestId("item-cp-ack-warning-0");
    expect(warning).toHaveTextContent("Sam Mason");
    expect(warning).toHaveTextContent(/not approved/i);

    // Cancel: nothing more is sent — only the initial (blocked) attempt.
    act(() => {
      fireEvent.click(screen.getByTestId("button-cp-ack-cancel"));
    });
    await waitFor(() => {
      expect(screen.queryByTestId("item-cp-ack-warning-0")).not.toBeInTheDocument();
    });
    const posts = requests.filter((r) => r.method === "POST" && r.url.includes("/certified-payroll/reports"));
    expect(posts).toHaveLength(1);
    expect(posts[0].body).toMatchObject({ acknowledgeWarnings: false });
  });

  it("confirming the dialog re-sends generation with acknowledgeWarnings: true", async () => {
    const requests = mockCpFetch();
    renderFolder();
    await pickWeekAndGenerate();

    await screen.findByTestId("item-cp-ack-warning-0");
    act(() => {
      fireEvent.click(screen.getByTestId("button-cp-ack-confirm"));
    });

    await waitFor(() => {
      const posts = requests.filter((r) => r.method === "POST" && r.url.includes("/certified-payroll/reports"));
      expect(posts).toHaveLength(2);
      expect(posts[1].body).toMatchObject({ weekStart: "2026-08-02", acknowledgeWarnings: true });
    });
  });

  it("shows who acknowledged and when on an acknowledged report in the history", async () => {
    mockCpFetch({
      reports: [{
        id: 501,
        payrollNumber: 1,
        weekStart: "2026-08-02",
        weekEnding: "2026-08-08",
        warnings: [{ code: "week_not_approved", workerId: 11, workerName: "Sam Mason" }],
        warningsAcknowledgedAt: "2026-08-10T15:30:00.000Z",
        warningsAcknowledgedBy: "boss@rcc.com",
        createdAt: "2026-08-10T15:30:00.000Z",
        updatedAt: "2026-08-10T15:30:00.000Z",
      }],
    });
    renderFolder();

    const badge = await screen.findByTestId("badge-cp-report-ack-501");
    expect(badge).toHaveTextContent("boss@rcc.com");
    // The acknowledgment timestamp is rendered too (locale-formatted date).
    expect(badge).toHaveTextContent(/2026/);
  });
});

describe("JobFolder — plat of survey inline preview", () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
    vi.unstubAllGlobals();
  });

  it("fetches the plat in-context and shows an inline image preview (no raw auth-gated link)", async () => {
    // jsdom has no createObjectURL; stub it so we can assert the modal uses
    // the blob URL rather than the raw streaming endpoint.
    const createObjectURL = vi.fn(() => "blob:preview-91");
    const revokeObjectURL = vi.fn();
    vi.stubGlobal("URL", Object.assign(Object.create(URL), { createObjectURL, revokeObjectURL }));

    mockFetch(makeFolder({ documents: [PLAT_DOC] }));
    renderFolder();

    const viewBtn = await screen.findByTestId("button-view-doc-91");
    act(() => {
      fireEvent.click(viewBtn);
    });

    const img = await screen.findByTestId("img-doc-preview");
    // The preview must point at the in-context fetched blob, never the
    // auth-gated streaming URL (which can drop the session in a PWA).
    expect(img).toHaveAttribute("src", "blob:preview-91");
    expect(createObjectURL).toHaveBeenCalledTimes(1);

    // Closing the viewer releases the blob URL.
    act(() => {
      fireEvent.click(screen.getByTestId("button-close-viewer"));
    });
    await waitFor(() => {
      expect(screen.queryByTestId("img-doc-preview")).not.toBeInTheDocument();
    });
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:preview-91");
  });

  it("shows no preview modal when the file stream fails", async () => {
    const createObjectURL = vi.fn(() => "blob:preview-91");
    vi.stubGlobal("URL", Object.assign(Object.create(URL), { createObjectURL, revokeObjectURL: vi.fn() }));

    mockFetch(makeFolder({ documents: [PLAT_DOC] }));
    // Override the storage route to 404 after mockFetch installed its mock.
    const baseFetch = globalThis.fetch;
    (globalThis as { fetch: typeof fetch }).fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("/api/storage/objects/")) {
        return new Response(JSON.stringify({ error: "File not found" }), {
          status: 404,
          headers: { "Content-Type": "application/json" },
        });
      }
      return baseFetch(input, init);
    }) as typeof fetch;

    renderFolder();
    const viewBtn = await screen.findByTestId("button-view-doc-91");
    act(() => {
      fireEvent.click(viewBtn);
    });

    // The failure surfaces as a toast; no broken preview modal appears.
    await waitFor(() => {
      expect(createObjectURL).not.toHaveBeenCalled();
    });
    expect(screen.queryByTestId("img-doc-preview")).not.toBeInTheDocument();
    expect(screen.queryByTestId("iframe-doc-preview")).not.toBeInTheDocument();
  });
});

describe("JobFolder — Complete job button", () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it("shows the Complete job button for a non-completed job", async () => {
    mockFetch(makeFolder({ status: "scheduled" }));
    renderFolder();

    expect(await screen.findByTestId("button-complete-job")).toBeInTheDocument();
    expect(screen.queryByTestId("badge-job-completed")).not.toBeInTheDocument();
  });

  it("replaces the button with a completed badge when the job is already completed", async () => {
    mockFetch(makeFolder({ status: "completed" }));
    renderFolder();

    expect(await screen.findByTestId("badge-job-completed")).toBeInTheDocument();
    expect(screen.queryByTestId("button-complete-job")).not.toBeInTheDocument();
  });

  it("uses the lead-completion path (PUT /leads/:id stage=completed) when a lead is linked", async () => {
    const requests = mockFetch(makeFolder({ status: "scheduled", withLead: true }));
    const { memory } = renderFolder();

    await openAndConfirm();

    await waitFor(() => {
      expect(
        requests.some((r) => r.method === "PUT" && /\/api\/leads\/42/.test(r.url)),
      ).toBe(true);
    });
    const leadReq = requests.find((r) => /\/api\/leads\/42/.test(r.url))!;
    expect(leadReq.body).toMatchObject({ stage: "completed" });
    // No-lead fallback must NOT be used when a lead is linked.
    expect(requests.some((r) => /\/api\/jobs\/\d+$/.test(r.url) && r.method === "PUT")).toBe(false);

    await waitFor(() => {
      expect(memory.history).toContain("/jobs");
    });
  });

  it("uses the no-lead fallback (PUT /jobs/:id status=completed) when no lead is linked", async () => {
    const requests = mockFetch(makeFolder({ status: "scheduled", withLead: false }));
    const { memory } = renderFolder();

    await openAndConfirm();

    await waitFor(() => {
      expect(
        requests.some((r) => r.method === "PUT" && /\/api\/jobs\/5$/.test(r.url)),
      ).toBe(true);
    });
    const jobReq = requests.find((r) => /\/api\/jobs\/5$/.test(r.url) && r.method === "PUT")!;
    expect(jobReq.body).toMatchObject({ status: "completed" });
    // Lead path must NOT be used when no lead is linked.
    expect(requests.some((r) => /\/api\/leads\//.test(r.url))).toBe(false);

    await waitFor(() => {
      expect(memory.history).toContain("/jobs");
    });
  });
});

describe("JobFolder — back navigation", () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
    vi.unstubAllGlobals();
  });

  it("Back returns to Scheduled Leads by default", async () => {
    mockFetch(makeFolder());
    const { memory } = renderFolder();

    const backBtn = await screen.findByTestId("button-back");
    act(() => {
      fireEvent.click(backBtn);
    });

    await waitFor(() => {
      expect(memory.history).toContain("/jobs");
    });
  });

  it("Back returns to Invoices when opened with a legacy ?from=completed link", async () => {
    mockFetch(makeFolder({ status: "completed" }));
    const { memory } = renderFolder(`/jobs/${JOB_ID}/folder?from=completed`);

    const backBtn = await screen.findByTestId("button-back");
    act(() => {
      fireEvent.click(backBtn);
    });

    await waitFor(() => {
      expect(memory.history).toContain("/invoices");
    });
    expect(memory.history).not.toContain("/jobs");
  });
});
