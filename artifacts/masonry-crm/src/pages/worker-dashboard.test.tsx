import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import { cleanup, render, screen, waitFor, fireEvent } from "@testing-library/react";
import "@testing-library/jest-dom/vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Router, Route, Switch } from "wouter";
import { memoryLocation } from "wouter/memory-location";

// The dashboard reads useToast at the top level (and PayrollProfileCard etc.
// use it too), so stub it. The photo-upload flow surfaces failures through
// window.alert, but the tax-form upload surfaces them through a destructive
// toast — so expose ONE stable spy every useToast() call shares, letting the
// tax-form tests assert the toast fired.
const { toastSpy } = vi.hoisted(() => ({ toastSpy: vi.fn() }));
vi.mock("@/hooks/use-toast", () => ({
  useToast: () => ({ toast: toastSpy, dismiss: vi.fn(), toasts: [] }),
}));

import WorkerDashboard from "./worker-dashboard";
import { LanguageProvider } from "@/lib/i18n";

interface Job {
  id: number;
  title: string;
  status: string;
  address: string | null;
  city: string | null;
  state: string | null;
  phase: string | null;
  updatedAt: string;
  clientFirstName: string | null;
  clientLastName: string | null;
}

// A single active job. Its updatedAt seeds the photo concurrency token that
// the upload handler requires before it will POST.
function makeJob(overrides: Partial<Job> = {}): Job {
  return {
    id: 100,
    title: "Job 100",
    status: "in_progress",
    address: "1 Main St",
    city: "Springfield",
    state: "IL",
    phase: null,
    updatedAt: "2026-06-01T00:00:00.000Z",
    clientFirstName: "Acme",
    clientLastName: "Co",
    ...overrides,
  };
}

type Recorded = { url: string; method: string; body: unknown };

// Build a fetch mock that serves the dashboard's GET queries and records every
// write, so a test can assert the upload fired. `errorOn`/`rejectOn` force a
// generic 500 or a network-level reject for a given endpoint fragment.
function mockApi(
  jobs: Job[],
  opts: {
    errorOn?: RegExp;
    rejectOn?: RegExp;
    rejectOnce?: RegExp;
    // Overrides merged into the default /worker-portal/me payload, so
    // readiness tests can drop the tax form or change classification.
    me?: Record<string, unknown>;
    // Payload served for /worker-portal/stats (defaults to zeros).
    stats?: { completedJobs: number; pendingJobs: number };
  } = {},
): { recorded: Recorded[]; fetchMock: ReturnType<typeof vi.fn> } {
  const recorded: Recorded[] = [];
  // Tracks whether the one-shot rejectOnce failure has already fired, so the
  // retry attempt can succeed and prove the retry path closes the loop.
  let rejectedOnce = false;
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    const method = (init?.method ?? "GET").toUpperCase();
    // The photo upload sends multipart FormData (not JSON), so record its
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
      // prove the catch branch handles a thrown error, not just a bad status.
      if (opts.rejectOn && opts.rejectOn.test(url)) {
        throw new TypeError("Failed to fetch");
      }
      // Fail only the FIRST matching write so a subsequent retry succeeds.
      if (opts.rejectOnce && !rejectedOnce && opts.rejectOnce.test(url)) {
        rejectedOnce = true;
        throw new TypeError("Failed to fetch");
      }
      // Simulate a generic server error (non-409) for the given endpoint.
      if (opts.errorOn && opts.errorOn.test(url)) {
        return new Response(JSON.stringify({ error: "Server exploded" }), {
          status: 500,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ ok: true, updatedAt: "2026-06-02T00:00:00.000Z" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }

    if (/\/worker-portal\/jobs$/.test(url)) {
      return new Response(JSON.stringify(jobs), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (/\/worker-portal\/leads$/.test(url)) {
      return new Response("[]", { status: 200, headers: { "Content-Type": "application/json" } });
    }
    if (/\/worker-portal\/me$/.test(url)) {
      return new Response(
        JSON.stringify({
          id: 1,
          name: "Worker One",
          email: "w1@example.com",
          status: "active",
          role: "member",
          classification: "w2",
          taxFormDriveFileId: "tax-1",
          ...(opts.me ?? {}),
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (/\/worker-portal\/stats$/.test(url)) {
      return new Response(
        JSON.stringify(opts.stats ?? { completedJobs: 0, pendingJobs: 0 }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (/\/photos$/.test(url)) {
      return new Response(JSON.stringify({ photos: [], updatedAt: "2026-06-01T00:00:00.000Z" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (/\/expenses$/.test(url)) {
      return new Response(JSON.stringify({ expenses: [], updatedAt: "2026-06-01T00:00:00.000Z" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
  });
  (globalThis as { fetch: typeof fetch }).fetch = fetchMock as unknown as typeof fetch;
  return { recorded, fetchMock };
}

// The dashboard's old tabs are routed sections now (sidebar navigation), so
// each test renders the section it exercises directly instead of switching
// tabs. Defaults to the Active Jobs section, where the photo/expense flows
// under test live.
function renderPage(section: "jobs" | "time" | "calendar" | "active" | "profile" = "active") {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false, gcTime: 0, refetchOnWindowFocus: false },
      mutations: { retry: false },
    },
  });
  const memory = memoryLocation({ path: `/worker-portal/${section}` });
  return render(
    <QueryClientProvider client={queryClient}>
      <LanguageProvider>
        <Router hook={memory.hook as unknown as Parameters<typeof Router>[0]["hook"]}>
          {/* Mirror the EmployeeRouter's section routes so in-page
              navigation (e.g. the Not Ready indicator jumping to the
              Profile tax form) actually swaps sections like the real app. */}
          <Switch>
            <Route path="/worker-portal/jobs">{() => <WorkerDashboard section="jobs" />}</Route>
            <Route path="/worker-portal/time">{() => <WorkerDashboard section="time" />}</Route>
            <Route path="/worker-portal/calendar">{() => <WorkerDashboard section="calendar" />}</Route>
            <Route path="/worker-portal/active">{() => <WorkerDashboard section="active" />}</Route>
            <Route path="/worker-portal/profile">{() => <WorkerDashboard section="profile" />}</Route>
          </Switch>
        </Router>
      </LanguageProvider>
    </QueryClientProvider>,
  );
}

// Drive the UI (rendered on the Active Jobs section) through to selecting a
// file on the hidden photo input: expand the job, open the upload dialog, then
// return the photo input element for the caller to fire a change on.
async function openPhotoUpload(): Promise<HTMLInputElement> {
  // Expand the job row so its "Upload Photo" control mounts.
  fireEvent.click(await screen.findByText("Job 100"));
  fireEvent.click(await screen.findByRole("button", { name: /Upload Photo/i }));
  return document.querySelector('input[type="file"][accept="image/*"]') as HTMLInputElement;
}

// Drive the Active Jobs section through to the expense dialog: expand the job
// so its expenses query loads (seeding the concurrency token submit requires),
// open the Log Expense dialog, and fill the required fields so the submit isn't
// blocked by the empty-field guard. Returns the Save button for the caller to click.
async function openExpenseDialog(): Promise<HTMLElement> {
  fireEvent.click(await screen.findByText("Job 100"));
  fireEvent.click(await screen.findByRole("button", { name: /Log Expense/i }));
  // The expenses query must have populated the concurrency token before submit;
  // it fires when the row expands. Fill the required description + amount (date
  // defaults to today) so the guard clause lets the POST through.
  const description = await screen.findByPlaceholderText("e.g. Concrete bags – Home Depot");
  fireEvent.change(description, { target: { value: "Cement" } });
  fireEvent.change(screen.getByPlaceholderText("0.00"), { target: { value: "42.50" } });
  return screen.getByRole("button", { name: /Save Expense/i });
}

let alertSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  localStorage.setItem("workerToken", "test-token");
  localStorage.setItem("workerName", "Worker One");
  alertSpy = vi.spyOn(window, "alert").mockImplementation(() => {});
});

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.clearAllMocks();
  vi.restoreAllMocks();
});

describe("worker portal photo upload — failure surfacing", () => {
  // A generic non-409 error (e.g. a 500) must surface the destructive failure
  // alert — never silently succeed — so a broken upload isn't invisible.
  it("alerts the failure on a non-409 error and does not close the dialog", async () => {
    const { recorded } = mockApi([makeJob()], {
      errorOn: /\/photos\/upload$/,
    });
    renderPage();

    const fileInput = await openPhotoUpload();
    const file = new File(["photo-bytes"], "progress.jpg", { type: "image/jpeg" });
    fireEvent.change(fileInput, { target: { files: [file] } });

    // The upload POST actually fired.
    await waitFor(() =>
      expect(recorded.filter((r) => /\/photos\/upload$/.test(r.url)).length).toBe(1),
    );
    // The failure surfaced via alert with the server's error message.
    await waitFor(() => expect(alertSpy).toHaveBeenCalledWith("Server exploded"));
    // NOT mis-routed to the 409 "photos changed elsewhere" conflict path.
    expect(alertSpy).not.toHaveBeenCalledWith(
      expect.stringContaining("Photos were changed elsewhere"),
    );
    // The dialog stays open (upload failed, so the target was not cleared) —
    // i.e. it did not silently succeed.
    expect(screen.getByText("Upload Progress Photo")).toBeInTheDocument();
  });

  // When fetch itself rejects (network error), the catch branch must surface
  // the same failure alert rather than leaving an unhandled promise rejection.
  it("alerts the failure when fetch rejects with a network error", { timeout: 30_000 }, async () => {
    const { recorded } = mockApi([makeJob()], {
      rejectOn: /\/photos\/upload$/,
    });
    renderPage();

    const fileInput = await openPhotoUpload();
    const file = new File(["photo-bytes"], "progress.jpg", { type: "image/jpeg" });
    fireEvent.change(fileInput, { target: { files: [file] } });

    await waitFor(() =>
      expect(recorded.filter((r) => /\/photos\/upload$/.test(r.url)).length).toBe(1),
    );
    // The thrown TypeError's message surfaces through the same alert path.
    await waitFor(() => expect(alertSpy).toHaveBeenCalledWith("Failed to fetch"));
    expect(alertSpy).not.toHaveBeenCalledWith(
      expect.stringContaining("Photos were changed elsewhere"),
    );
    expect(screen.getByText("Upload Progress Photo")).toBeInTheDocument();
  });
});

describe("worker portal photo upload — retry banner", () => {
  // After a failure the photo dialog must show a persistent "upload failed —
  // retry" banner (not just the transient alert), and tapping retry must
  // re-attempt the exact same file. When the retry succeeds the banner clears
  // and the dialog closes — the same safety net the tax-form card has.
  it("shows a persistent retry banner and re-uploads the same file on retry", async () => {
    const { recorded } = mockApi([makeJob()], {
      rejectOnce: /\/photos\/upload$/,
    });
    renderPage();

    const fileInput = await openPhotoUpload();
    const file = new File(["photo-bytes"], "progress.jpg", { type: "image/jpeg" });
    fireEvent.change(fileInput, { target: { files: [file] } });

    // The first upload fired and failed.
    await waitFor(() =>
      expect(recorded.filter((r) => /\/photos\/upload$/.test(r.url)).length).toBe(1),
    );
    await waitFor(() => expect(alertSpy).toHaveBeenCalledWith("Failed to fetch"));

    // The persistent retry banner is now on screen, naming the failed file.
    const retryButton = await screen.findByTestId("photo-upload-retry");
    expect(screen.getByTestId("photo-upload-error")).toBeInTheDocument();
    expect(screen.getByText("progress.jpg")).toBeInTheDocument();

    // Tap retry — the mock only rejects once, so this attempt succeeds.
    fireEvent.click(retryButton);

    // The upload fired a SECOND time with the same file (retry re-attempted).
    await waitFor(() =>
      expect(recorded.filter((r) => /\/photos\/upload$/.test(r.url)).length).toBe(2),
    );
    const uploads = recorded.filter((r) => /\/photos\/upload$/.test(r.url));
    expect((uploads[1].body as { file?: File }).file).toBeInstanceOf(File);

    // Success closes the dialog and clears the failure banner.
    await waitFor(() =>
      expect(screen.queryByTestId("photo-upload-error")).not.toBeInTheDocument(),
    );
    await waitFor(() =>
      expect(screen.queryByText("Upload Progress Photo")).not.toBeInTheDocument(),
    );
  });
});

describe("worker portal expense/receipt submit — retry banner", () => {
  // After a failed submit the expense dialog must show a persistent "save
  // failed — retry" banner, and tapping retry must re-submit the same form
  // data. When the retry succeeds the banner clears and the dialog closes.
  it("shows a persistent retry banner and re-submits on retry", async () => {
    const { recorded } = mockApi([makeJob()], {
      rejectOnce: /\/jobs\/100\/expenses$/,
    });
    renderPage();

    const saveButton = await openExpenseDialog();
    fireEvent.click(saveButton);

    // The first submit fired and failed.
    await waitFor(() =>
      expect(
        recorded.filter((r) => r.method === "POST" && /\/jobs\/100\/expenses$/.test(r.url)).length,
      ).toBe(1),
    );
    await waitFor(() => expect(alertSpy).toHaveBeenCalledWith("Failed to fetch"));

    // The persistent retry banner is now on screen inside the open dialog.
    const retryButton = await screen.findByTestId("expense-submit-retry");
    expect(screen.getByTestId("expense-submit-error")).toBeInTheDocument();

    // Tap retry — the mock only rejects once, so this attempt succeeds.
    fireEvent.click(retryButton);

    // The submit fired a SECOND time with the same form data.
    await waitFor(() =>
      expect(
        recorded.filter((r) => r.method === "POST" && /\/jobs\/100\/expenses$/.test(r.url)).length,
      ).toBe(2),
    );
    const submits = recorded.filter(
      (r) => r.method === "POST" && /\/jobs\/100\/expenses$/.test(r.url),
    );
    expect((submits[1].body as { description?: string }).description).toBe("Cement");
    expect((submits[1].body as { amount?: string }).amount).toBe("42.5");

    // Success closes the dialog and clears the failure banner.
    await waitFor(() =>
      expect(screen.queryByTestId("expense-submit-error")).not.toBeInTheDocument(),
    );
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: /Save Expense/i })).not.toBeInTheDocument(),
    );
  });
});

describe("worker portal expense/receipt submit — failure surfacing", () => {
  // A generic non-409 error (e.g. a 500) must surface the destructive failure
  // alert — never silently succeed — so a broken receipt submit isn't invisible.
  it("alerts the failure on a non-409 error and keeps the dialog open", async () => {
    const { recorded } = mockApi([makeJob()], {
      errorOn: /\/jobs\/100\/expenses$/,
    });
    renderPage();

    const saveButton = await openExpenseDialog();
    fireEvent.click(saveButton);

    // The expense POST actually fired.
    await waitFor(() =>
      expect(
        recorded.filter((r) => r.method === "POST" && /\/jobs\/100\/expenses$/.test(r.url)).length,
      ).toBe(1),
    );
    // The failure surfaced via alert with the server's error message.
    await waitFor(() => expect(alertSpy).toHaveBeenCalledWith("Server exploded"));
    // NOT mis-routed to the 409 "expenses changed elsewhere" conflict path.
    expect(alertSpy).not.toHaveBeenCalledWith(
      expect.stringContaining("Expenses were changed elsewhere"),
    );
    // The dialog stays open (submit failed, so the form was not reset/closed) —
    // i.e. it did not silently succeed. The Save button only exists inside the
    // open dialog ("Log Expense" also names the trigger button + dialog title).
    expect(screen.getByRole("button", { name: /Save Expense/i })).toBeInTheDocument();
  });

  // When fetch itself rejects (network error), the catch branch must surface
  // the same failure alert rather than leaving an unhandled promise rejection.
  it("alerts the failure when fetch rejects with a network error", { timeout: 30_000 }, async () => {
    const { recorded } = mockApi([makeJob()], {
      rejectOn: /\/jobs\/100\/expenses$/,
    });
    renderPage();

    const saveButton = await openExpenseDialog();
    fireEvent.click(saveButton);

    await waitFor(() =>
      expect(
        recorded.filter((r) => r.method === "POST" && /\/jobs\/100\/expenses$/.test(r.url)).length,
      ).toBe(1),
    );
    // The thrown TypeError's message surfaces through the same alert path.
    await waitFor(() => expect(alertSpy).toHaveBeenCalledWith("Failed to fetch"));
    expect(screen.getByRole("button", { name: /Save Expense/i })).toBeInTheDocument();
  });
});

// Drive the active-jobs tab into the expense dialog, attach a receipt file of
// the given MIME type, and return the "Scan with AI" button. The scan button
// only mounts for image receipts, so pass an image/* type. Fill the required
// fields first so we can later assert they stay editable after a failed scan.
async function openExpenseDialogWithReceipt(fileType: string): Promise<HTMLElement> {
  fireEvent.click(await screen.findByText("Job 100"));
  fireEvent.click(await screen.findByRole("button", { name: /Log Expense/i }));
  // The receipt <input> is distinguished from the photo input by its accept
  // attribute (photos are image/* only; receipts also allow .pdf).
  const receiptInput = document.querySelector(
    'input[type="file"][accept="image/*,.pdf"]',
  ) as HTMLInputElement;
  const file = new File(["receipt-bytes"], "receipt", { type: fileType });
  fireEvent.change(receiptInput, { target: { files: [file] } });
  return screen.findByRole("button", { name: /Scan with AI/i });
}

describe("worker portal AI receipt scan — failure surfacing", () => {
  // A 500 from the scan endpoint must fire the "Scan failed" destructive toast
  // and drop out of the spinning "Scanning..." state so the worker can still
  // fill the fields in manually — never leave them stuck mid-scan.
  it("shows the scan-failed toast on a 500 and leaves the form editable", async () => {
    const { recorded } = mockApi([makeJob()], {
      errorOn: /\/ai\/scan-receipt$/,
    });
    renderPage();

    const scanButton = await openExpenseDialogWithReceipt("image/jpeg");
    fireEvent.click(scanButton);

    // The scan POST actually fired.
    await waitFor(() =>
      expect(recorded.filter((r) => /\/ai\/scan-receipt$/.test(r.url)).length).toBe(1),
    );
    // The destructive failure toast fired.
    await waitFor(() =>
      expect(toastSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          title: "Scan failed",
          description: "We couldn't read this receipt. Fill in the details manually.",
          variant: "destructive",
        }),
      ),
    );
    // The success toast ("Receipt scanned") never fired.
    expect(toastSpy).not.toHaveBeenCalledWith(
      expect.objectContaining({ title: "Receipt scanned" }),
    );
    // The form dropped out of the "Scanning..." spinner back to an editable
    // state: the button is clickable again and the fields are still there.
    await waitFor(() =>
      expect(screen.getByRole("button", { name: /Scan with AI/i })).toBeEnabled(),
    );
    expect(screen.queryByText("Scanning...")).not.toBeInTheDocument();
    expect(screen.getByPlaceholderText("e.g. Concrete bags – Home Depot")).toBeEnabled();
  });

  // When fetch itself rejects (network error / timeout), the catch branch must
  // fire the same destructive toast and clear the scanning state rather than
  // leaving an unhandled rejection and a stuck spinner.
  it("shows the scan-failed toast when fetch rejects and leaves the form editable", async () => {
    const { recorded } = mockApi([makeJob()], {
      rejectOn: /\/ai\/scan-receipt$/,
    });
    renderPage();

    const scanButton = await openExpenseDialogWithReceipt("image/jpeg");
    fireEvent.click(scanButton);

    await waitFor(() =>
      expect(recorded.filter((r) => /\/ai\/scan-receipt$/.test(r.url)).length).toBe(1),
    );
    await waitFor(() =>
      expect(toastSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          title: "Scan failed",
          description: "We couldn't read this receipt. Fill in the details manually.",
          variant: "destructive",
        }),
      ),
    );
    expect(toastSpy).not.toHaveBeenCalledWith(
      expect.objectContaining({ title: "Receipt scanned" }),
    );
    await waitFor(() =>
      expect(screen.getByRole("button", { name: /Scan with AI/i })).toBeEnabled(),
    );
    expect(screen.queryByText("Scanning...")).not.toBeInTheDocument();
  });

  // An unsupported image type (e.g. BMP — not in the scannable JPG/PNG/GIF/WebP
  // set) must early-return with the "Can't scan this file" toast and never hit
  // the network, so the worker is told to enter the details manually instead.
  it("shows the unsupported-file toast and never calls the scan endpoint", async () => {
    const { recorded } = mockApi([makeJob()]);
    renderPage();

    const scanButton = await openExpenseDialogWithReceipt("image/bmp");
    fireEvent.click(scanButton);

    await waitFor(() =>
      expect(toastSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          title: "Can't scan this file",
          description:
            "Only photo receipts (JPG/PNG/GIF/WebP) can be scanned. Fill in the details manually for PDFs.",
          variant: "destructive",
        }),
      ),
    );
    // No scan request was ever made.
    expect(recorded.filter((r) => /\/ai\/scan-receipt$/.test(r.url)).length).toBe(0);
    // The button never entered the scanning state.
    expect(screen.queryByText("Scanning...")).not.toBeInTheDocument();
  });
});

describe("worker portal tax-form upload — failure surfacing", () => {
  // A 500 must fire the "Upload failed" destructive toast — never the success
  // toast — so a broken W-4/W-9 upload isn't silently treated as saved.
  it("shows the destructive toast on a 500 and not the success toast", async () => {
    const { recorded } = mockApi([makeJob()], {
      errorOn: /\/me\/tax-form\/upload$/,
    });
    renderPage("profile");

    const input = (await screen.findByTestId("profile-tax-form-input")) as HTMLInputElement;
    const file = new File(["pdf-bytes"], "w4.pdf", { type: "application/pdf" });
    fireEvent.change(input, { target: { files: [file] } });

    // The upload POST actually fired.
    await waitFor(() =>
      expect(recorded.filter((r) => /\/me\/tax-form\/upload$/.test(r.url)).length).toBe(1),
    );
    // The destructive failure toast fired with the server's error message.
    await waitFor(() =>
      expect(toastSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          title: "Failed to upload tax form",
          description: "Server exploded",
          variant: "destructive",
        }),
      ),
    );
    // The success toast ("{form} uploaded") never fired.
    expect(toastSpy).not.toHaveBeenCalledWith(
      expect.objectContaining({ title: expect.stringContaining("uploaded") }),
    );
  });

  // When fetch itself rejects (network error), the catch branch must fire the
  // same destructive toast rather than leaving an unhandled promise rejection.
  it("shows the destructive toast when fetch rejects with a network error", async () => {
    const { recorded } = mockApi([makeJob()], {
      rejectOn: /\/me\/tax-form\/upload$/,
    });
    renderPage("profile");

    const input = (await screen.findByTestId("profile-tax-form-input")) as HTMLInputElement;
    const file = new File(["pdf-bytes"], "w4.pdf", { type: "application/pdf" });
    fireEvent.change(input, { target: { files: [file] } });

    await waitFor(() =>
      expect(recorded.filter((r) => /\/me\/tax-form\/upload$/.test(r.url)).length).toBe(1),
    );
    await waitFor(() =>
      expect(toastSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          title: "Failed to upload tax form",
          description: "Failed to fetch",
          variant: "destructive",
        }),
      ),
    );
    expect(toastSpy).not.toHaveBeenCalledWith(
      expect.objectContaining({ title: expect.stringContaining("uploaded") }),
    );
  });

  // After a failure the card must show a persistent "upload failed — retry"
  // banner (not just a transient toast), and tapping retry must re-attempt the
  // exact same file. When the retry succeeds the banner clears and the success
  // toast fires — closing the loop so a compliance-critical form isn't lost.
  it("shows a persistent retry banner and re-uploads the same file on retry", async () => {
    // Fail the upload only until we clear the flag, so the first attempt errors
    // (network reject) and the retry can succeed.
    let failNext = true;
    const recorded: Recorded[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = (init?.method ?? "GET").toUpperCase();
      if (method !== "GET") {
        let body: unknown;
        if (init?.body instanceof FormData) {
          body = Object.fromEntries((init.body as FormData).entries());
        } else if (init?.body) {
          body = JSON.parse(String(init.body));
        }
        recorded.push({ url, method, body });
        if (/\/me\/tax-form\/upload$/.test(url) && failNext) {
          throw new TypeError("Failed to fetch");
        }
        return new Response(
          JSON.stringify({ taxFormDriveFileId: "tax-2", taxFormFileName: "w4.pdf", taxFormKind: "w4" }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (/\/worker-portal\/jobs$/.test(url)) {
        return new Response(JSON.stringify([makeJob()]), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (/\/worker-portal\/leads$/.test(url)) {
        return new Response("[]", { status: 200, headers: { "Content-Type": "application/json" } });
      }
      if (/\/worker-portal\/me$/.test(url)) {
        return new Response(
          JSON.stringify({
            id: 1,
            name: "Worker One",
            email: "w1@example.com",
            status: "active",
            role: "member",
            classification: "w2",
            taxFormDriveFileId: "tax-1",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
    });
    (globalThis as { fetch: typeof fetch }).fetch = fetchMock as unknown as typeof fetch;

    renderPage("profile");

    const input = (await screen.findByTestId("profile-tax-form-input")) as HTMLInputElement;
    const file = new File(["pdf-bytes"], "w4.pdf", { type: "application/pdf" });
    fireEvent.change(input, { target: { files: [file] } });

    // The first upload fired and failed via the destructive toast.
    await waitFor(() =>
      expect(recorded.filter((r) => /\/me\/tax-form\/upload$/.test(r.url)).length).toBe(1),
    );
    await waitFor(() =>
      expect(toastSpy).toHaveBeenCalledWith(
        expect.objectContaining({ title: "Failed to upload tax form", variant: "destructive" }),
      ),
    );

    // The persistent retry banner is now on screen (not just a gone toast).
    const retryButton = await screen.findByTestId("profile-tax-form-retry");
    expect(screen.getByTestId("profile-tax-form-error")).toBeInTheDocument();

    // Let the retry succeed, then tap it.
    failNext = false;
    fireEvent.click(retryButton);

    // The upload fired a SECOND time with the same file (retry re-attempted).
    await waitFor(() =>
      expect(recorded.filter((r) => /\/me\/tax-form\/upload$/.test(r.url)).length).toBe(2),
    );
    const uploads = recorded.filter((r) => /\/me\/tax-form\/upload$/.test(r.url));
    expect((uploads[1].body as { file?: File }).file).toBeInstanceOf(File);

    // The success toast fired and the failure banner cleared.
    await waitFor(() =>
      expect(toastSpy).toHaveBeenCalledWith(
        expect.objectContaining({ title: expect.stringContaining("uploaded") }),
      ),
    );
    await waitFor(() =>
      expect(screen.queryByTestId("profile-tax-form-error")).not.toBeInTheDocument(),
    );
  });
});

describe("worker dashboard stats & ready-to-work indicator", () => {
  // The two stat cards must render the counts served by /worker-portal/stats.
  it("renders the completed and pending assigned-job counts", async () => {
    mockApi([], { stats: { completedJobs: 7, pendingJobs: 3 } });
    renderPage("jobs");

    expect(await screen.findByTestId("stat-completed-jobs-count")).toHaveTextContent("7");
    expect(screen.getByTestId("stat-pending-jobs-count")).toHaveTextContent("3");
    expect(screen.getByText("Completed Jobs")).toBeInTheDocument();
    expect(screen.getByText("Pending Jobs")).toBeInTheDocument();
  });

  // Tax form on file → green "Ready to Work", no red state, and the
  // missing-tax-form banner stays hidden too.
  it("shows the green Ready to Work state when a tax form is on file", async () => {
    mockApi([], { me: { taxFormKind: "w4" } });
    renderPage("jobs");

    const ready = await screen.findByTestId("readiness-ready");
    expect(ready).toHaveTextContent("Ready to Work");
    // The description names the specific form on file.
    expect(ready).toHaveTextContent("W-4");
    expect(screen.queryByTestId("readiness-not-ready")).not.toBeInTheDocument();
    expect(screen.queryByTestId("banner-missing-tax-form")).not.toBeInTheDocument();
  });

  // No tax form → red "Not Ready to Work" naming the form the worker's
  // classification requires (W-9 for 1099), and tapping it lands on the
  // Profile tab's tax-form card.
  it("shows the red Not Ready state and jumps to the Profile tax form on tap", async () => {
    // jsdom doesn't implement scrollIntoView; the jump handler calls it on
    // the tax-form card after switching tabs.
    Element.prototype.scrollIntoView = vi.fn();
    mockApi([], { me: { taxFormDriveFileId: null, classification: "1099" } });
    renderPage("jobs");

    const notReady = await screen.findByTestId("readiness-not-ready");
    expect(notReady).toHaveTextContent("Not Ready to Work");
    expect(notReady).toHaveTextContent("W-9");
    expect(screen.queryByTestId("readiness-ready")).not.toBeInTheDocument();

    fireEvent.click(notReady);
    // The Profile tab mounted with the tax form upload card.
    await waitFor(() => expect(screen.getByTestId("profile-tax-form")).toBeInTheDocument());
  });

  // Unknown classification still shows the red state with the generic
  // "tax form" wording instead of a wrong specific form name.
  it("falls back to generic wording when classification is missing", async () => {
    mockApi([], { me: { taxFormDriveFileId: null, classification: undefined } });
    renderPage("jobs");

    const notReady = await screen.findByTestId("readiness-not-ready");
    expect(notReady).toHaveTextContent("Upload your tax form to get ready.");
  });
});
