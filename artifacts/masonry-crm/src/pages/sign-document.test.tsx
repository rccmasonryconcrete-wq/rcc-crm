import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import { cleanup, render, screen, waitFor, fireEvent } from "@testing-library/react";
import "@testing-library/jest-dom/vitest";
import { Router, Route } from "wouter";
import { memoryLocation } from "wouter/memory-location";

import SignDocument from "./sign-document";
import { LanguageProvider } from "@/lib/i18n";
import { snapshotCustomerTerms, customerTermsForLocale } from "@workspace/customer-terms";

// A signing payload already in the signed state, so the page renders the
// thank-you screen directly. `documentType` decides whether the
// "keep an eye on your email" note should show (estimates only).
function makeSignedDoc(documentType: "estimate" | "invoice_attachment") {
  const base = {
    status: "signed" as const,
    documentType,
    documentId: 1,
    attachmentIndex: documentType === "invoice_attachment" ? 0 : null,
    documentName: documentType === "estimate" ? "Quote RCC-1001" : "Invoice INV-2001 – Contract.pdf",
    client: { firstName: "Jane", lastName: "Doe", company: null },
  };
  if (documentType === "estimate") {
    return {
      ...base,
      documentDisplay: {
        estimateNumber: "RCC-1001",
        estimateTitle: "Patio rebuild",
        total: 5000,
        scopeOfWork: "Rebuild patio",
        lineItems: [],
        clientName: "Jane Doe",
        alreadySigned: true,
        signedAt: "2026-07-01T00:00:00.000Z",
        signerName: "Jane Doe",
      },
    };
  }
  return {
    ...base,
    documentDisplay: {
      invoiceNumber: "INV-2001",
      invoiceTitle: "Final invoice",
      attachmentName: "Contract.pdf",
      alreadySigned: true,
      signedAt: "2026-07-01T00:00:00.000Z",
      signerName: "Jane Doe",
    },
  };
}

function mockSigningFetch(doc: unknown) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () =>
      new Response(JSON.stringify(doc), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    ),
  );
}

function renderSignPage() {
  const { hook } = memoryLocation({ path: "/sign/tok123" });
  return render(
    <LanguageProvider>
      <Router hook={hook}>
        <Route path="/sign/:token" component={SignDocument} />
      </Router>
    </LanguageProvider>,
  );
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  localStorage.clear();
});

describe("sign-document signed thank-you state", () => {
  it.each(["en", "es"])("preserves custom deposits without conflicting default terms (%s)", async (locale) => {
    localStorage.setItem("rcc-lang", locale);
    const customerTerms = snapshotCustomerTerms("Original Contractor");
    const doc = makeSignedDoc("estimate");
    mockSigningFetch({
      ...doc,
      status: "pending",
      documentDisplay: {
        ...doc.documentDisplay,
        alreadySigned: false,
        customerTerms,
        deposits: { scheduling: 10, commencement: 40, completion: 50 },
      },
    });
    const { container } = renderSignPage();
    await waitFor(() => expect(container.querySelector('[data-testid="retained-customer-terms"]')).not.toBeNull());
    const terms = customerTermsForLocale(customerTerms, locale)!;
    for (const term of terms.payment.slice(0, 3)) expect(container).not.toHaveTextContent(term);
    for (const term of terms.payment.slice(3)) expect(container).toHaveTextContent(term);
    for (const pct of ["10%", "40%", "50%"]) expect(container).toHaveTextContent(pct);
  });
  it("shows the email next-steps note for a signed quote (EN)", async () => {
    localStorage.setItem("rcc-lang", "en");
    mockSigningFetch(makeSignedDoc("estimate"));
    renderSignPage();

    const note = await screen.findByTestId("note-email-next-steps");
    expect(note).toBeVisible();
    expect(note).toHaveTextContent("Keep an eye on your email");
    expect(note).toHaveTextContent(/confirmation and next steps within 24 hours/i);
  });

  it("shows the email next-steps note for a signed quote (ES)", async () => {
    localStorage.setItem("rcc-lang", "es");
    mockSigningFetch(makeSignedDoc("estimate"));
    renderSignPage();

    const note = await screen.findByTestId("note-email-next-steps");
    expect(note).toBeVisible();
    expect(note).toHaveTextContent("Esté atento a su correo electrónico");
    expect(note).toHaveTextContent(/dentro de 24 horas/i);
  });

  it("does NOT show the note when an invoice attachment was signed", async () => {
    localStorage.setItem("rcc-lang", "en");
    mockSigningFetch(makeSignedDoc("invoice_attachment"));
    renderSignPage();

    // Wait until the thank-you screen has rendered, then assert absence.
    await waitFor(() => {
      expect(screen.getByText(/Invoice INV-2001/)).toBeInTheDocument();
    });
    expect(screen.queryByTestId("note-email-next-steps")).not.toBeInTheDocument();
  });
});

// A pending signing payload: the page should render the signature form.
function makePendingDoc() {
  return {
    status: "pending" as const,
    documentType: "estimate" as const,
    documentId: 1,
    attachmentIndex: null,
    documentName: "Quote RCC-1001",
    client: { firstName: "Jane", lastName: "Doe", company: null },
    documentDisplay: {
      estimateNumber: "RCC-1001",
      estimateTitle: "Patio rebuild",
      total: 5000,
      scopeOfWork: "Rebuild patio",
      lineItems: [],
      clientName: "Jane Doe",
      alreadySigned: false,
    },
  };
}

const TYPED_SIG_DATA_URL = "data:image/png;base64,TYPEDSIG";

describe("sign-document signing submission flow", () => {
  beforeEach(() => {
    localStorage.setItem("rcc-lang", "en");
    vi.stubGlobal("umami", { track: vi.fn() });
    // jsdom has no canvas implementation; stub a minimal 2d context so the
    // typed-signature renderer produces a PNG data URL like in the browser.
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
      fillRect: vi.fn(),
      fillText: vi.fn(),
      measureText: vi.fn(() => ({ width: 100 })),
      beginPath: vi.fn(),
      moveTo: vi.fn(),
      lineTo: vi.fn(),
      stroke: vi.fn(),
      set fillStyle(_v: string) {},
      set strokeStyle(_v: string) {},
      set lineWidth(_v: number) {},
      set lineCap(_v: string) {},
      set lineJoin(_v: string) {},
      set font(_v: string) {},
      set textAlign(_v: string) {},
      set textBaseline(_v: string) {},
    } as unknown as CanvasRenderingContext2D);
    vi.spyOn(HTMLCanvasElement.prototype, "toDataURL").mockReturnValue(TYPED_SIG_DATA_URL);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  function mockPendingThenSubmit(submitResponse: Response) {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/submit")) return submitResponse;
      return new Response(JSON.stringify(makePendingDoc()), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });
    vi.stubGlobal("fetch", fetchMock);
    return fetchMock;
  }

  async function typeSignatureAndSubmit() {
    // Wait for the pending form to load, switch to typed-signature mode.
    const typeBtn = await screen.findByRole("button", { name: "Type Signature" });
    fireEvent.click(typeBtn);

    const sigInput = screen.getByPlaceholderText("Type your signature...");
    fireEvent.change(sigInput, { target: { value: "Jane Q. Doe" } });

    const nameInput = screen.getByPlaceholderText("Your full legal name") as HTMLInputElement;
    fireEvent.change(nameInput, { target: { value: "Jane Q. Doe" } });

    fireEvent.click(screen.getByRole("button", { name: /submit signature/i }));
  }

  it("submits a typed signature and shows the thank-you screen", async () => {
    const fetchMock = mockPendingThenSubmit(
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );
    renderSignPage();

    await typeSignatureAndSubmit();

    // Thank-you screen appears, greeting the name typed at submit time.
    expect(await screen.findByText("Document Signed!")).toBeVisible();
    expect(screen.getByText(/Jane/)).toBeInTheDocument();

    // Assert the POST body: signature as a PNG data URL plus the signer name.
    const submitCall = fetchMock.mock.calls.find(([u]) => String(u).endsWith("/submit"));
    expect(submitCall).toBeTruthy();
    const [url, init] = submitCall! as unknown as [string, RequestInit];
    expect(url).toContain("/api/signing/tok123/submit");
    expect(init.method).toBe("POST");
    const body = JSON.parse(String(init.body));
    expect(body).toEqual({
      signatureData: TYPED_SIG_DATA_URL,
      signerName: "Jane Q. Doe",
    });
    expect(window.umami?.track).toHaveBeenCalledTimes(1);
    expect(window.umami?.track).toHaveBeenCalledWith("quote_signed", {
      signature_method: "type",
    });
  });

  it("shows the server error and keeps the form usable when submit fails", async () => {
    const fetchMock = mockPendingThenSubmit(
      new Response(JSON.stringify({ error: "Signing link expired" }), {
        status: 400,
        headers: { "Content-Type": "application/json" },
      }),
    );
    renderSignPage();

    await typeSignatureAndSubmit();

    // Error message from the server is displayed…
    expect(await screen.findByText("Signing link expired")).toBeVisible();
    // …and no thank-you screen.
    expect(screen.queryByText("Document Signed!")).not.toBeInTheDocument();
    expect(window.umami?.track).not.toHaveBeenCalled();

    // The form stays usable: signature input keeps its value and the submit
    // button is enabled again for a retry.
    expect(screen.getByPlaceholderText("Type your signature...")).toHaveValue("Jane Q. Doe");
    const submitBtn = screen.getByRole("button", { name: /submit signature/i });
    expect(submitBtn).toBeEnabled();

    // Retrying issues a second POST.
    fireEvent.click(submitBtn);
    await waitFor(() => {
      const posts = fetchMock.mock.calls.filter(([u]) => String(u).endsWith("/submit"));
      expect(posts).toHaveLength(2);
    });
  });

  // Simulate hand-drawing a signature on the canvas: press, drag, release.
  function drawOnCanvas(canvas: HTMLCanvasElement) {
    fireEvent.mouseDown(canvas, { clientX: 20, clientY: 40 });
    fireEvent.mouseMove(canvas, { clientX: 120, clientY: 60 });
    fireEvent.mouseMove(canvas, { clientX: 220, clientY: 50 });
    fireEvent.mouseUp(canvas);
  }

  it("submits a drawn signature with the canvas data URL and signer name", async () => {
    const fetchMock = mockPendingThenSubmit(
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );
    const { container } = renderSignPage();

    // Draw mode is the default; wait for the pending form (canvas) to appear.
    await screen.findByRole("button", { name: "Draw Signature" });
    const canvas = container.querySelector("canvas") as HTMLCanvasElement;
    expect(canvas).toBeTruthy();

    drawOnCanvas(canvas);

    const nameInput = screen.getByPlaceholderText("Your full legal name") as HTMLInputElement;
    fireEvent.change(nameInput, { target: { value: "Jane Q. Doe" } });

    fireEvent.click(screen.getByRole("button", { name: /submit signature/i }));

    expect(await screen.findByText("Document Signed!")).toBeVisible();

    // The POST body carries the canvas's PNG data URL plus the signer name.
    const submitCall = fetchMock.mock.calls.find(([u]) => String(u).endsWith("/submit"));
    expect(submitCall).toBeTruthy();
    const [url, init] = submitCall! as unknown as [string, RequestInit];
    expect(url).toContain("/api/signing/tok123/submit");
    expect(init.method).toBe("POST");
    const body = JSON.parse(String(init.body));
    expect(body).toEqual({
      signatureData: TYPED_SIG_DATA_URL,
      signerName: "Jane Q. Doe",
    });
    expect(window.umami?.track).toHaveBeenCalledTimes(1);
    expect(window.umami?.track).toHaveBeenCalledWith("quote_signed", {
      signature_method: "draw",
    });
  });

  it("blocks submit while the canvas is empty, until something is drawn", async () => {
    const fetchMock = mockPendingThenSubmit(
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );
    const { container } = renderSignPage();

    await screen.findByRole("button", { name: "Draw Signature" });
    const canvas = container.querySelector("canvas") as HTMLCanvasElement;

    // Empty canvas: the "Draw your signature here" hint shows and submit is
    // disabled, so no POST can be made.
    expect(screen.getByText("Draw your signature here")).toBeInTheDocument();
    const submitBtn = screen.getByRole("button", { name: /submit signature/i });
    expect(submitBtn).toBeDisabled();
    fireEvent.click(submitBtn);
    expect(fetchMock.mock.calls.filter(([u]) => String(u).endsWith("/submit"))).toHaveLength(0);

    // Drawing enables submit; clearing the canvas disables it again.
    drawOnCanvas(canvas);
    expect(submitBtn).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: /clear/i }));
    expect(submitBtn).toBeDisabled();
    expect(fetchMock.mock.calls.filter(([u]) => String(u).endsWith("/submit"))).toHaveLength(0);
  });
});
