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

// openServerDoc talks to the network; stub it so the "View permit" path can be
// exercised without a real fetch.
const openServerDocSpy = vi.hoisted(() =>
  vi.fn(async (): Promise<{ ok: boolean; message?: string }> => ({ ok: true })),
);
vi.mock("@/lib/open-server-doc", () => ({
  openServerDoc: openServerDocSpy,
}));

// The page reads `verifiedPortal` off the auth context to gate the admin-only
// manual deposit-email send/re-send buttons. Module-scope mutable state (with
// a stable hook fn) lets each test pick the role; default is admin.
const authState = vi.hoisted(() => ({ verifiedPortal: "admin" as string | null }));
vi.mock("@/components/auth-provider", () => ({
  useAuthContext: () => authState,
}));

import RtpLeads from "./rtp-leads";
import { LanguageProvider } from "@/lib/i18n";
import type { RtpLead } from "@workspace/api-client-react";

// A fully-populated RTP lead row. Individual tests override just the fields
// they care about. Defaults describe a fresh job with nothing done yet.
function makeLead(overrides: Partial<RtpLead> = {}): RtpLead {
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
    permitAppSubmitted: false,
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

// Build a fetch mock that serves the RTP list and records every write, so a
// test can assert exactly which endpoint/body a card control fired. `writes`
// lets a test force a non-200 (e.g. a 409) for a given endpoint fragment.
function mockApi(
  leads: RtpLead[],
  opts: { conflictOn?: RegExp; errorOn?: RegExp; rejectOn?: RegExp; resendSent?: boolean } = {},
): { recorded: Recorded[]; fetchMock: ReturnType<typeof vi.fn> } {
  const recorded: Recorded[] = [];
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    const method = (init?.method ?? "GET").toUpperCase();
    // The permit upload sends multipart FormData (not JSON), so record its
    // fields as a plain object instead of JSON-parsing the body.
    let body: unknown;
    if (init?.body instanceof FormData) {
      body = Object.fromEntries((init.body as FormData).entries());
    } else if (init?.body) {
      body = JSON.parse(String(init.body));
    } else {
      body = undefined;
    }

    if (method !== "GET") {
      recorded.push({ url, method, body });
      // Simulate a network-level failure (fetch itself rejects) so tests can
      // prove the error branch handles a thrown error, not just a bad status.
      if (opts.rejectOn && opts.rejectOn.test(url)) {
        throw new TypeError("Failed to fetch");
      }
      if (opts.conflictOn && opts.conflictOn.test(url)) {
        return new Response(JSON.stringify({ code: "stale_write" }), {
          status: 409,
          headers: { "Content-Type": "application/json" },
        });
      }
      // Simulate a generic server error (non-409) for the given endpoint.
      if (opts.errorOn && opts.errorOn.test(url)) {
        return new Response(JSON.stringify({ error: "Server exploded" }), {
          status: 500,
          headers: { "Content-Type": "application/json" },
        });
      }
      // The manual deposit-email send responds with a `sent` outcome flag the
      // page inspects (false = no email on file → destructive toast).
      if (/\/resend-deposit-email$/.test(url)) {
        return new Response(
          JSON.stringify({ success: true, sent: opts.resendSent ?? true }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }

    if (/\/api\/rtp-leads(\?|$)/.test(url)) {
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
  return { recorded, fetchMock };
}

function renderPage() {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false, gcTime: 0, refetchOnWindowFocus: false },
      mutations: { retry: false },
    },
  });
  const memory = memoryLocation({ path: "/rtp-leads" });
  return render(
    <QueryClientProvider client={queryClient}>
      <LanguageProvider>
        <Router hook={memory.hook as unknown as Parameters<typeof Router>[0]["hook"]}>
          <RtpLeads />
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
  authState.verifiedPortal = "admin";
});

describe("RTP checklist card — deposit link", () => {
  // Typing a deposit link and blurring the input must PATCH the checklist with
  // the new link and the job's updatedAt concurrency token. Save-on-blur (not
  // per-keystroke) is the whole reason the draft state exists.
  it("saves the deposit link on blur", async () => {
    const { recorded } = mockApi([makeLead()]);
    renderPage();

    const input = await screen.findByTestId("input-rtp-deposit-link-100");
    fireEvent.change(input, { target: { value: "https://pay.me/acme" } });
    fireEvent.blur(input);

    await waitFor(() =>
      expect(writesTo(recorded, /\/api\/jobs\/100\/rtp-checklist$/).length).toBe(1),
    );
    const [call] = writesTo(recorded, /\/api\/jobs\/100\/rtp-checklist$/);
    expect(call.method).toBe("PATCH");
    expect(call.body).toMatchObject({
      depositLink: "https://pay.me/acme",
      expectedUpdatedAt: "2026-06-01T00:00:00.000Z",
    });
  });

  // Blurring without changing the value must not fire a redundant PATCH.
  it("does not PATCH when the link is unchanged", async () => {
    const { recorded } = mockApi([makeLead({ depositLink: "https://pay.me/acme" })]);
    renderPage();

    const input = await screen.findByTestId("input-rtp-deposit-link-100");
    fireEvent.blur(input);

    // Give any errant mutation a tick to fire.
    await new Promise((r) => setTimeout(r, 20));
    expect(writesTo(recorded, /\/rtp-checklist$/).length).toBe(0);
  });
});

describe("RTP checklist card — permit submitted toggle", () => {
  // The manual "Permit app submitted?" checkbox PATCHes permitAppSubmitted.
  it("patches permitAppSubmitted when checked", async () => {
    const { recorded } = mockApi([makeLead()]);
    renderPage();

    const cb = await screen.findByTestId("checkbox-rtp-permit-submitted-100");
    fireEvent.click(cb);

    await waitFor(() =>
      expect(writesTo(recorded, /\/rtp-checklist$/).length).toBe(1),
    );
    expect(writesTo(recorded, /\/rtp-checklist$/)[0].body).toMatchObject({
      permitAppSubmitted: true,
      expectedUpdatedAt: "2026-06-01T00:00:00.000Z",
    });
  });
});

describe("RTP checklist card — permit approved toggle", () => {
  // With a permit doc already on file (and not yet auto-approved), checking
  // "Permit approved?" must route through the shared permit-complete endpoint
  // so the dashboard's Permits card clears too — NOT a plain override PATCH.
  it("routes through permit-complete when a doc is on file", async () => {
    const { recorded } = mockApi([
      makeLead({ hasPermitDoc: true, permitDocDriveFileId: "drive-1", permitAutoApproved: false }),
    ]);
    renderPage();

    const cb = await screen.findByTestId("checkbox-rtp-permit-approved-100");
    fireEvent.click(cb);

    await waitFor(() =>
      expect(writesTo(recorded, /\/api\/jobs\/100\/permit\/complete$/).length).toBe(1),
    );
    const [call] = writesTo(recorded, /\/permit\/complete$/);
    expect(call.method).toBe("POST");
    expect(call.body).toMatchObject({ expectedUpdatedAt: "2026-06-01T00:00:00.000Z" });
    // It must NOT also fire a checklist override PATCH.
    expect(writesTo(recorded, /\/rtp-checklist$/).length).toBe(0);
  });

  // With no doc on file, checking the box falls back to a manual override PATCH
  // and surfaces the "upload the permit to sync" hint toast.
  it("uses a manual override and hints to upload when no doc is on file", async () => {
    const { recorded } = mockApi([makeLead({ hasPermitDoc: false })]);
    renderPage();

    const cb = await screen.findByTestId("checkbox-rtp-permit-approved-100");
    fireEvent.click(cb);

    await waitFor(() =>
      expect(writesTo(recorded, /\/rtp-checklist$/).length).toBe(1),
    );
    expect(writesTo(recorded, /\/rtp-checklist$/)[0].body).toMatchObject({
      permitApprovedOverride: true,
    });
    expect(writesTo(recorded, /\/permit\/complete$/).length).toBe(0);
    expect(toastSpy).toHaveBeenCalledWith(
      expect.objectContaining({ title: "Upload the permit to sync" }),
    );
  });
});

describe("RTP checklist card — deposit paid override", () => {
  // Checking "25% deposit paid?" when the auto value says unpaid pins a true
  // override via the checklist PATCH.
  it("sets a true override when checked", async () => {
    const { recorded } = mockApi([makeLead({ depositAutoPaid: false, depositPaid: false })]);
    renderPage();

    const cb = await screen.findByTestId("checkbox-rtp-deposit-paid-100");
    fireEvent.click(cb);

    await waitFor(() =>
      expect(writesTo(recorded, /\/rtp-checklist$/).length).toBe(1),
    );
    expect(writesTo(recorded, /\/rtp-checklist$/)[0].body).toMatchObject({
      depositPaidOverride: true,
    });
  });

  // Unchecking a box the auto value would keep checked writes a false override
  // so the office's call sticks.
  it("sets a false override when unchecked", async () => {
    const { recorded } = mockApi([makeLead({ depositAutoPaid: true, depositPaid: true })]);
    renderPage();

    const cb = await screen.findByTestId("checkbox-rtp-deposit-paid-100");
    fireEvent.click(cb);

    await waitFor(() =>
      expect(writesTo(recorded, /\/rtp-checklist$/).length).toBe(1),
    );
    expect(writesTo(recorded, /\/rtp-checklist$/)[0].body).toMatchObject({
      depositPaidOverride: false,
    });
  });
});

describe("RTP checklist card — schedule entry points", () => {
  // The header calendar icon (shown only when ready) opens the schedule dialog;
  // confirming POSTs the schedule with the prefilled start date.
  it("schedules from the header calendar icon", async () => {
    const { recorded } = mockApi([makeLead({ readyToSchedule: true })]);
    renderPage();

    const headerBtn = await screen.findByTestId("button-rtp-schedule-header-1");
    fireEvent.click(headerBtn);

    const confirm = await screen.findByRole("button", { name: "Schedule job" });
    fireEvent.click(confirm);

    await waitFor(() =>
      expect(writesTo(recorded, /\/api\/rtp-leads\/1\/schedule$/).length).toBe(1),
    );
    const [call] = writesTo(recorded, /\/schedule$/);
    expect(call.method).toBe("POST");
    expect(call.body).toHaveProperty("startDate");
    expect(toastSpy).toHaveBeenCalledWith(
      expect.objectContaining({ title: "Job scheduled" }),
    );
  });

  // The bottom "Schedule" button opens the same dialog and confirms the same
  // way — proving both entry points share the schedule flow.
  it("schedules from the bottom Schedule button", async () => {
    const { recorded } = mockApi([makeLead({ readyToSchedule: true })]);
    renderPage();

    const bottomBtn = await screen.findByTestId("button-rtp-schedule-1");
    fireEvent.click(bottomBtn);

    const confirm = await screen.findByRole("button", { name: "Schedule job" });
    fireEvent.click(confirm);

    await waitFor(() =>
      expect(writesTo(recorded, /\/api\/rtp-leads\/1\/schedule$/).length).toBe(1),
    );
    expect(writesTo(recorded, /\/schedule$/)[0].method).toBe("POST");
  });

  // Cards that are not ready must not offer either schedule entry point.
  it("hides both schedule entry points until ready", async () => {
    mockApi([makeLead({ readyToSchedule: false })]);
    renderPage();

    await screen.findByTestId("card-rtp-100");
    expect(screen.queryByTestId("button-rtp-schedule-header-1")).not.toBeInTheDocument();
    expect(screen.queryByTestId("button-rtp-schedule-1")).not.toBeInTheDocument();
  });

  // A job already scheduled but still awaiting its permit shows here for permit
  // tracking: it must never offer a schedule button (it's already scheduled),
  // and it surfaces the "awaiting permit" note instead.
  it("marks a scheduled-but-permit-pending row and hides scheduling", async () => {
    mockApi([makeLead({ stage: "scheduled", readyToSchedule: true })]);
    renderPage();

    await screen.findByTestId("card-rtp-100");
    expect(screen.getByTestId("text-rtp-scheduled-permit-100")).toBeInTheDocument();
    expect(screen.getByText("Scheduled · permit pending")).toBeInTheDocument();
    expect(screen.queryByTestId("button-rtp-schedule-header-1")).not.toBeInTheDocument();
    expect(screen.queryByTestId("button-rtp-schedule-1")).not.toBeInTheDocument();
  });
});

describe("RTP checklist card — optimistic concurrency", () => {
  // A 409 from a checklist PATCH must surface the "out of date" refresh toast
  // rather than a generic save-failed error.
  it("shows the refresh toast on a 409 conflict", async () => {
    mockApi([makeLead()], { conflictOn: /\/rtp-checklist$/ });
    renderPage();

    const cb = await screen.findByTestId("checkbox-rtp-permit-submitted-100");
    fireEvent.click(cb);

    await waitFor(() =>
      expect(toastSpy).toHaveBeenCalledWith(
        expect.objectContaining({ title: "This row is out of date" }),
      ),
    );
    expect(toastSpy).not.toHaveBeenCalledWith(
      expect.objectContaining({ title: "Couldn't save" }),
    );
  });
});

describe("RTP checklist card — job grouping", () => {
  // Two leads/quotes linked to the same job must collapse into ONE card with a
  // multi-quote badge and both RCC numbers, not two separate cards.
  it("merges multiple leads on the same job into one card", async () => {
    mockApi([
      makeLead({ leadId: 1, jobId: 100, rccNumber: "1001" }),
      makeLead({ leadId: 2, jobId: 100, rccNumber: "1002" }),
    ]);
    renderPage();

    await screen.findByTestId("card-rtp-100");
    const cards = document.querySelectorAll('[data-testid^="card-rtp-"]');
    expect(cards.length).toBe(1);
    // Both RCC numbers appear on the single merged card header.
    expect(screen.getByText(/RCC# 1001, 1002/)).toBeInTheDocument();
    // The multi-quote count badge is shown.
    expect(screen.getByText("2 quotes")).toBeInTheDocument();
  });

  // Scheduling a grouped card uses the primary lead's id — the server advances
  // the sibling leads.
  it("schedules a grouped card via the primary lead id", async () => {
    const { recorded } = mockApi([
      makeLead({ leadId: 1, jobId: 100, readyToSchedule: true }),
      makeLead({ leadId: 2, jobId: 100, readyToSchedule: true }),
    ]);
    renderPage();

    const bottomBtn = await screen.findByTestId("button-rtp-schedule-1");
    fireEvent.click(bottomBtn);
    fireEvent.click(await screen.findByRole("button", { name: "Schedule job" }));

    await waitFor(() =>
      expect(writesTo(recorded, /\/api\/rtp-leads\/1\/schedule$/).length).toBe(1),
    );
    // Never the sibling lead's endpoint.
    expect(writesTo(recorded, /\/api\/rtp-leads\/2\/schedule$/).length).toBe(0);
  });
});

describe("RTP checklist card — permit document upload", () => {
  // Clicking "Upload permit" wires the hidden file input to this job, so
  // selecting a file must POST it to the documents/upload endpoint as multipart
  // FormData carrying the permit category and the job's concurrency token, and
  // surface the "Permit uploaded" toast.
  it("uploads the selected file with the permit category and token", async () => {
    const { recorded } = mockApi([makeLead({ hasPermitDoc: false })]);
    renderPage();

    // The button primes the upload refs (target job + updatedAt) then clicks
    // the hidden input; selecting a file is what actually fires the POST.
    const uploadBtn = await screen.findByTestId("button-rtp-upload-permit-100");
    fireEvent.click(uploadBtn);

    const fileInput = document.querySelector('input[type="file"]') as HTMLInputElement;
    expect(fileInput).toBeInTheDocument();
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
    await waitFor(() =>
      expect(toastSpy).toHaveBeenCalledWith(
        expect.objectContaining({ title: "Permit uploaded" }),
      ),
    );
  });

  // A 409 stale_write on the upload must surface the shared "out of date"
  // refresh toast, not the generic upload-failed error.
  it("shows the refresh toast on a 409 stale-write during upload", async () => {
    mockApi([makeLead({ hasPermitDoc: false })], {
      conflictOn: /\/documents\/upload$/,
    });
    renderPage();

    const uploadBtn = await screen.findByTestId("button-rtp-upload-permit-100");
    fireEvent.click(uploadBtn);

    const fileInput = document.querySelector('input[type="file"]') as HTMLInputElement;
    const file = new File(["permit-bytes"], "permit.pdf", { type: "application/pdf" });
    fireEvent.change(fileInput, { target: { files: [file] } });

    await waitFor(() =>
      expect(toastSpy).toHaveBeenCalledWith(
        expect.objectContaining({ title: "This row is out of date" }),
      ),
    );
    expect(toastSpy).not.toHaveBeenCalledWith(
      expect.objectContaining({ title: "Upload failed" }),
    );
  });

  // A generic non-409 error (e.g. a 500) must surface the destructive "Upload
  // failed" toast — never the success toast — so a broken upload isn't silent.
  it("shows the destructive upload-failed toast on a non-409 error", async () => {
    mockApi([makeLead({ hasPermitDoc: false })], {
      errorOn: /\/documents\/upload$/,
    });
    renderPage();

    const uploadBtn = await screen.findByTestId("button-rtp-upload-permit-100");
    fireEvent.click(uploadBtn);

    const fileInput = document.querySelector('input[type="file"]') as HTMLInputElement;
    const file = new File(["permit-bytes"], "permit.pdf", { type: "application/pdf" });
    fireEvent.change(fileInput, { target: { files: [file] } });

    await waitFor(() =>
      expect(toastSpy).toHaveBeenCalledWith(
        expect.objectContaining({ title: "Upload failed", variant: "destructive" }),
      ),
    );
    expect(toastSpy).not.toHaveBeenCalledWith(
      expect.objectContaining({ title: "Permit uploaded" }),
    );
    expect(toastSpy).not.toHaveBeenCalledWith(
      expect.objectContaining({ title: "This row is out of date" }),
    );
  });

  // When fetch itself rejects (network error), the error branch must catch it
  // and surface the same "Upload failed" toast rather than leaving an unhandled
  // promise rejection.
  it("shows the upload-failed toast when fetch rejects with a network error", async () => {
    mockApi([makeLead({ hasPermitDoc: false })], {
      rejectOn: /\/documents\/upload$/,
    });
    renderPage();

    const uploadBtn = await screen.findByTestId("button-rtp-upload-permit-100");
    fireEvent.click(uploadBtn);

    const fileInput = document.querySelector('input[type="file"]') as HTMLInputElement;
    const file = new File(["permit-bytes"], "permit.pdf", { type: "application/pdf" });
    fireEvent.change(fileInput, { target: { files: [file] } });

    await waitFor(() =>
      expect(toastSpy).toHaveBeenCalledWith(
        expect.objectContaining({ title: "Upload failed", variant: "destructive" }),
      ),
    );
    expect(toastSpy).not.toHaveBeenCalledWith(
      expect.objectContaining({ title: "Permit uploaded" }),
    );
  });
});

describe("RTP checklist card — view permit document", () => {
  // With a permit doc on file, "View permit" streams it through openServerDoc
  // (which carries the session cookie), targeting the drive file id.
  it("opens the drive file via openServerDoc", async () => {
    mockApi([makeLead({ hasPermitDoc: true, permitDocDriveFileId: "drive-1" })]);
    renderPage();

    const viewBtn = await screen.findByTestId("button-rtp-view-permit-100");
    fireEvent.click(viewBtn);

    await waitFor(() => expect(openServerDocSpy).toHaveBeenCalledTimes(1));
    expect(openServerDocSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        url: expect.stringContaining("/api/drive/files/drive-1"),
      }),
    );
  });

  // When openServerDoc reports the file is unavailable, the card surfaces the
  // "Permit unavailable" toast rather than silently failing.
  it("surfaces the unavailable toast when openServerDoc fails", async () => {
    openServerDocSpy.mockResolvedValueOnce({ ok: false, message: "File not found" });
    mockApi([makeLead({ hasPermitDoc: true, permitDocDriveFileId: "drive-1" })]);
    renderPage();

    const viewBtn = await screen.findByTestId("button-rtp-view-permit-100");
    fireEvent.click(viewBtn);

    await waitFor(() =>
      expect(toastSpy).toHaveBeenCalledWith(
        expect.objectContaining({ title: "Permit unavailable" }),
      ),
    );
  });
});

describe("RTP checklist card — manual deposit-email send/re-send (admin only)", () => {
  // Once the email went out, admins get a "Re-send email" action next to the
  // "Email sent" indicator. Clicking it POSTs the resend endpoint and shows
  // the success toast.
  it("re-sends via POST and toasts success when sent", async () => {
    const { recorded } = mockApi([
      makeLead({
        depositLink: "https://pay.me/acme",
        depositEmailSentAt: "2026-06-02T00:00:00.000Z",
      } as Partial<RtpLead>),
    ]);
    renderPage();

    const btn = await screen.findByTestId("button-rtp-resend-deposit-email-100");
    fireEvent.click(btn);

    await waitFor(() =>
      expect(writesTo(recorded, /\/api\/jobs\/100\/resend-deposit-email$/).length).toBe(1),
    );
    expect(writesTo(recorded, /\/resend-deposit-email$/)[0].method).toBe("POST");
    await waitFor(() =>
      expect(toastSpy).toHaveBeenCalledWith(
        expect.objectContaining({ title: "Deposit email sent" }),
      ),
    );
  });

  // A saved link whose automatic email never went out gets a manual "Send
  // email" action (same endpoint).
  it("offers a manual send when the link exists but no email went out", async () => {
    const { recorded } = mockApi([makeLead({ depositLink: "https://pay.me/acme" })]);
    renderPage();

    const btn = await screen.findByTestId("button-rtp-send-deposit-email-100");
    fireEvent.click(btn);

    await waitFor(() =>
      expect(writesTo(recorded, /\/resend-deposit-email$/).length).toBe(1),
    );
  });

  // sent:false = the server resolved no client email (and raised the existing
  // admin notification) — the page must surface that, not claim success.
  it("shows the no-email toast when the server reports sent:false", async () => {
    mockApi(
      [makeLead({ depositLink: "https://pay.me/acme" })],
      { resendSent: false },
    );
    renderPage();

    fireEvent.click(await screen.findByTestId("button-rtp-send-deposit-email-100"));

    await waitFor(() =>
      expect(toastSpy).toHaveBeenCalledWith(
        expect.objectContaining({ title: "No email on file", variant: "destructive" }),
      ),
    );
  });

  it("toasts the failure when the resend endpoint errors", async () => {
    mockApi(
      [makeLead({ depositLink: "https://pay.me/acme" })],
      { errorOn: /\/resend-deposit-email$/ },
    );
    renderPage();

    fireEvent.click(await screen.findByTestId("button-rtp-send-deposit-email-100"));

    await waitFor(() =>
      expect(toastSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          title: "Couldn't send the deposit email",
          variant: "destructive",
        }),
      ),
    );
  });

  // PM/foreman workers share this page but the API rejects worker tokens with
  // 403 — so the buttons must not render for them at all.
  it("hides the send and re-send buttons for non-admin (PM/foreman) users", async () => {
    authState.verifiedPortal = null;
    mockApi([
      makeLead({
        depositLink: "https://pay.me/acme",
        depositEmailSentAt: "2026-06-02T00:00:00.000Z",
      } as Partial<RtpLead>),
    ]);
    renderPage();

    // Card rendered (indicator visible) but no admin-only action buttons.
    await screen.findByTestId("text-rtp-deposit-email-sent-100");
    expect(screen.queryByTestId("button-rtp-resend-deposit-email-100")).toBeNull();
    expect(screen.queryByTestId("button-rtp-send-deposit-email-100")).toBeNull();
  });
});
