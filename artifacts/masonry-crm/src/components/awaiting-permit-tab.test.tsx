import { describe, it, expect, afterEach, vi } from "vitest";
import { cleanup, render, screen, waitFor, fireEvent } from "@testing-library/react";
import "@testing-library/jest-dom/vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Router } from "wouter";
import { memoryLocation } from "wouter/memory-location";

const toastSpy = vi.hoisted(() => vi.fn());
vi.mock("@/hooks/use-toast", () => ({
  useToast: () => ({ toast: toastSpy, dismiss: vi.fn(), toasts: [] }),
}));

const openServerDocSpy = vi.hoisted(() =>
  vi.fn(async (): Promise<{ ok: boolean; message?: string }> => ({ ok: true })),
);
vi.mock("@/lib/open-server-doc", () => ({
  openServerDoc: openServerDocSpy,
}));

import AwaitingPermitTab from "./awaiting-permit-tab";
import { LanguageProvider } from "@/lib/i18n";
import type { RtpLead } from "@workspace/api-client-react";

// A lead waiting on the city: permit needed, application submitted, not yet
// approved. That's the only population this endpoint returns.
function makeAwaitingLead(overrides: Partial<RtpLead> = {}): RtpLead {
  return {
    leadId: 1,
    jobId: 100,
    jobTitle: "Job 100",
    stage: "rtp",
    clientName: "Acme Co",
    rccNumber: "1001",
    address: "1 Main St, Springfield, IL",
    permitNeeded: true,
    depositLink: null,
    permitAppSubmitted: true,
    permitApprovedOverride: null,
    depositPaidOverride: null,
    permitAutoApproved: false,
    depositAutoPaid: false,
    permitApproved: false,
    depositPaid: false,
    hasPermitDoc: false,
    permitDocDriveFileId: null,
    depositsTotal: 0,
    quoteTotal: 10000,
    depositThreshold: 2500,
    readyToSchedule: false,
    updatedAt: "2026-06-01T00:00:00.000Z",
    ...overrides,
  };
}

type Recorded = { url: string; method: string; body: unknown };

function mockApi(leads: RtpLead[]): { recorded: Recorded[] } {
  const recorded: Recorded[] = [];
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    const method = (init?.method ?? "GET").toUpperCase();
    let body: unknown;
    if (init?.body instanceof FormData) {
      body = Object.fromEntries((init.body as FormData).entries());
    } else if (init?.body) {
      body = JSON.parse(String(init.body));
    }
    if (method !== "GET") {
      recorded.push({ url, method, body });
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (/\/api\/awaiting-permit-leads(\?|$)/.test(url)) {
      return new Response(JSON.stringify(leads), {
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
  return { recorded };
}

function renderTab() {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false, gcTime: 0, refetchOnWindowFocus: false },
      mutations: { retry: false },
    },
  });
  const memory = memoryLocation({ path: "/jobs" });
  return render(
    <QueryClientProvider client={queryClient}>
      <LanguageProvider>
        <Router hook={memory.hook as unknown as Parameters<typeof Router>[0]["hook"]}>
          <AwaitingPermitTab />
        </Router>
      </LanguageProvider>
    </QueryClientProvider>,
  );
}

function writesTo(recorded: Recorded[], re: RegExp) {
  return recorded.filter((r) => re.test(r.url));
}

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("Awaiting Permit tab — rendering", () => {
  it("renders one card per job with client info, permit status, and stage badge", async () => {
    mockApi([makeAwaitingLead({ stage: "scheduled" })]);
    renderTab();

    await screen.findByTestId("card-awaiting-permit-100");
    expect(screen.getByText(/RCC# 1001/)).toBeInTheDocument();
    expect(screen.getByText("Acme Co")).toBeInTheDocument();
    expect(screen.getByTestId("text-awaiting-status-100")).toHaveTextContent(
      "Permit application submitted — waiting on approval",
    );
    expect(screen.getByTestId("badge-awaiting-stage-100")).toHaveTextContent("Scheduled");
  });

  it("groups multiple leads on the same job into one card", async () => {
    mockApi([
      makeAwaitingLead({ leadId: 1, jobId: 100, rccNumber: "1001" }),
      makeAwaitingLead({ leadId: 2, jobId: 100, rccNumber: "1002" }),
    ]);
    renderTab();

    await screen.findByTestId("card-awaiting-permit-100");
    expect(document.querySelectorAll('[data-testid^="card-awaiting-permit-"]').length).toBe(1);
    expect(screen.getByText(/RCC# 1001, 1002/)).toBeInTheDocument();
  });

  it("shows the empty state when nothing is waiting on a permit", async () => {
    mockApi([]);
    renderTab();

    await screen.findByTestId("text-awaiting-permit-empty");
  });
});

describe("Awaiting Permit tab — mark approved", () => {
  // With a permit doc on file, approving must route through the shared
  // permit-complete endpoint (so the dashboard's Permits card clears too).
  it("routes through permit-complete when a doc is on file", async () => {
    const { recorded } = mockApi([
      makeAwaitingLead({ hasPermitDoc: true, permitDocDriveFileId: "drive-1" }),
    ]);
    renderTab();

    fireEvent.click(await screen.findByTestId("button-awaiting-mark-approved-100"));

    await waitFor(() =>
      expect(writesTo(recorded, /\/api\/jobs\/100\/permit\/complete$/).length).toBe(1),
    );
    const [call] = writesTo(recorded, /\/permit\/complete$/);
    expect(call.method).toBe("POST");
    expect(call.body).toMatchObject({ expectedUpdatedAt: "2026-06-01T00:00:00.000Z" });
    expect(writesTo(recorded, /\/rtp-checklist$/).length).toBe(0);
    await waitFor(() =>
      expect(toastSpy).toHaveBeenCalledWith(
        expect.objectContaining({ title: "Permit approved" }),
      ),
    );
  });

  // With no doc yet, approving falls back to a manual override PATCH and
  // surfaces the upload hint.
  it("uses a manual override and hints to upload when no doc is on file", async () => {
    const { recorded } = mockApi([makeAwaitingLead({ hasPermitDoc: false })]);
    renderTab();

    fireEvent.click(await screen.findByTestId("button-awaiting-mark-approved-100"));

    await waitFor(() =>
      expect(writesTo(recorded, /\/api\/jobs\/100\/rtp-checklist$/).length).toBe(1),
    );
    expect(writesTo(recorded, /\/rtp-checklist$/)[0].body).toMatchObject({
      permitApprovedOverride: true,
      expectedUpdatedAt: "2026-06-01T00:00:00.000Z",
    });
    expect(writesTo(recorded, /\/permit\/complete$/).length).toBe(0);
    expect(toastSpy).toHaveBeenCalledWith(
      expect.objectContaining({ title: "Upload the permit to sync" }),
    );
  });
});

describe("Awaiting Permit tab — permit document upload", () => {
  it("uploads the selected file with the permit category and token", async () => {
    const { recorded } = mockApi([makeAwaitingLead({ hasPermitDoc: false })]);
    renderTab();

    fireEvent.click(await screen.findByTestId("button-awaiting-upload-permit-100"));

    const fileInput = document.querySelector('input[type="file"]') as HTMLInputElement;
    const file = new File(["permit-bytes"], "permit.pdf", { type: "application/pdf" });
    fireEvent.change(fileInput, { target: { files: [file] } });

    await waitFor(() =>
      expect(writesTo(recorded, /\/api\/jobs\/100\/documents\/upload$/).length).toBe(1),
    );
    const [call] = writesTo(recorded, /\/documents\/upload$/);
    expect(call.method).toBe("POST");
    expect(call.body).toMatchObject({
      category: "permit",
      fileName: "permit.pdf",
      expectedUpdatedAt: "2026-06-01T00:00:00.000Z",
    });
  });
});
