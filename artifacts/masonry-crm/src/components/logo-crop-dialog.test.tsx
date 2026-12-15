import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import "@testing-library/jest-dom/vitest";
import { Router } from "wouter";
import { memoryLocation } from "wouter/memory-location";
import { LanguageProvider } from "@/lib/i18n";
import { LogoCropDialog } from "./logo-crop-dialog";

// Mocks for the Settings-page mount used by the SVG-bypass test. These have
// to be hoisted above the import of `settings` further down.
vi.mock("@/components/auth-provider", () => ({
  useAuthContext: () => ({
    isLoading: false,
    hasSession: true,
    pinVerified: true,
    verifiedPortal: "admin",
    companyName: "Acme Masonry",
    companyId: 1,
    portalChoice: "admin" as const,
    setPortalChoice: vi.fn(),
    refreshPinStatus: vi.fn(async () => {}),
    logout: vi.fn(),
  }),
}));

vi.mock("@/hooks/use-toast", () => ({
  useToast: () => ({ toast: vi.fn(), dismiss: vi.fn(), toasts: [] }),
}));

// Track the most recent toBlob mime so we can assert the canvas was asked to
// encode in the expected format. (LogoCropDialog seeds the resulting Blob's
// `.type` from this mime, so checking the Blob is equivalent — but capturing
// the call is helpful when debugging failures.)
let lastToBlobMime: string | null = null;

let originalCreateObjectURL: typeof URL.createObjectURL | undefined;
let originalRevokeObjectURL: typeof URL.revokeObjectURL | undefined;

beforeEach(() => {
  lastToBlobMime = null;

  originalCreateObjectURL = URL.createObjectURL;
  originalRevokeObjectURL = URL.revokeObjectURL;
  URL.createObjectURL = vi.fn(() => "blob:mock-url");
  URL.revokeObjectURL = vi.fn();

  // jsdom doesn't implement canvas APIs; stub the minimum the component uses.
  HTMLCanvasElement.prototype.getContext = vi.fn(() => ({
    clearRect: vi.fn(),
    drawImage: vi.fn(),
  })) as unknown as HTMLCanvasElement["getContext"];
  HTMLCanvasElement.prototype.toBlob = function (
    cb: BlobCallback,
    mime?: string,
  ) {
    lastToBlobMime = mime ?? null;
    cb(new Blob(["x"], { type: mime ?? "image/png" }));
  } as unknown as HTMLCanvasElement["toBlob"];

  // Radix Dialog and the pointer-capture drag handler both rely on pointer
  // capture APIs that jsdom doesn't ship.
  if (!Element.prototype.hasPointerCapture) {
    Element.prototype.hasPointerCapture = () => false;
  }
  if (!(Element.prototype as unknown as { setPointerCapture?: unknown }).setPointerCapture) {
    (Element.prototype as unknown as { setPointerCapture: (id: number) => void }).setPointerCapture =
      () => {};
  }
  if (!Element.prototype.releasePointerCapture) {
    Element.prototype.releasePointerCapture = () => {};
  }
  // Radix Slider observes its track size via ResizeObserver, which jsdom
  // does not implement. A no-op stub is sufficient for these tests.
  if (!(globalThis as { ResizeObserver?: unknown }).ResizeObserver) {
    (globalThis as { ResizeObserver: unknown }).ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    };
  }
});

afterEach(() => {
  cleanup();
  if (originalCreateObjectURL) URL.createObjectURL = originalCreateObjectURL;
  if (originalRevokeObjectURL) URL.revokeObjectURL = originalRevokeObjectURL;
  vi.clearAllMocks();
});

function makeFile(type: string, name: string): File {
  // The bytes don't matter — we never actually decode them because jsdom's
  // <img> doesn't paint; we synthesize the onLoad event manually below.
  return new File([new Uint8Array([0])], name, { type });
}

async function loadImageInDialog(naturalWidth = 400, naturalHeight = 400) {
  const img = (await screen.findByAltText("Logo preview")) as HTMLImageElement;
  Object.defineProperty(img, "naturalWidth", { value: naturalWidth, configurable: true });
  Object.defineProperty(img, "naturalHeight", { value: naturalHeight, configurable: true });
  await act(async () => {
    fireEvent.load(img);
  });
  return img;
}

describe("LogoCropDialog confirm callback", () => {
  it("emits an image/png Blob with a .png filename for PNG inputs", async () => {
    const onConfirm = vi.fn();
    render(
      <LogoCropDialog
        file={makeFile("image/png", "acme-logo.png")}
        open
        onCancel={vi.fn()}
        onConfirm={onConfirm}
      />,
    );

    await loadImageInDialog();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /save logo/i }));
    });

    await waitFor(() => expect(onConfirm).toHaveBeenCalledTimes(1));
    const [blob, fileName] = onConfirm.mock.calls[0];
    expect(blob).toBeInstanceOf(Blob);
    expect((blob as Blob).type).toBe("image/png");
    expect(fileName).toBe("acme-logo-cropped.png");
    expect(lastToBlobMime).toBe("image/png");
  });

  it("emits an image/jpeg Blob with a .jpg filename for JPEG inputs", async () => {
    const onConfirm = vi.fn();
    render(
      <LogoCropDialog
        file={makeFile("image/jpeg", "team-photo.jpg")}
        open
        onCancel={vi.fn()}
        onConfirm={onConfirm}
      />,
    );

    await loadImageInDialog();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /save logo/i }));
    });

    await waitFor(() => expect(onConfirm).toHaveBeenCalledTimes(1));
    const [blob, fileName] = onConfirm.mock.calls[0];
    expect((blob as Blob).type).toBe("image/jpeg");
    expect(fileName).toBe("team-photo-cropped.jpg");
    expect(lastToBlobMime).toBe("image/jpeg");
  });

  it("re-encodes WEBP inputs as PNG so the saved logo stays lossless", async () => {
    const onConfirm = vi.fn();
    render(
      <LogoCropDialog
        file={makeFile("image/webp", "fancy.webp")}
        open
        onCancel={vi.fn()}
        onConfirm={onConfirm}
      />,
    );

    await loadImageInDialog();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /save logo/i }));
    });

    await waitFor(() => expect(onConfirm).toHaveBeenCalledTimes(1));
    const [blob, fileName] = onConfirm.mock.calls[0];
    // WEBP isn't a guaranteed canvas output target, so the component falls
    // back to PNG. Filename + Blob mime should agree with that contract.
    expect((blob as Blob).type).toBe("image/png");
    expect(fileName).toBe("fancy-cropped.png");
    expect(lastToBlobMime).toBe("image/png");
  });
});

describe("LogoCropDialog SVG bypass", () => {
  function jsonResponse(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), {
      status,
      headers: { "Content-Type": "application/json" },
    });
  }

  it("uploads SVG logos directly without ever opening the crop dialog", async () => {
    // Settings is dynamically imported here (after the vi.mock calls above
    // have been registered) so the auth-provider/use-toast stubs are wired in.
    const Settings = (await import("@/pages/settings")).default;

    const seen: Array<{ url: string; method: string; body?: unknown }> = [];

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = (init?.method || "GET").toUpperCase();
      let body: unknown = undefined;
      if (typeof init?.body === "string") {
        try { body = JSON.parse(init.body); } catch { body = init.body; }
      }
      seen.push({ url, method, body });

      if (url.endsWith("/api/companies/current") && method === "GET") {
        return jsonResponse({ email: "", emailDisplayName: "", logoUrl: null });
      }
      if (url.endsWith("/api/auth/companies") && method === "GET") {
        return jsonResponse([]);
      }
      if (url.endsWith("/api/storage/uploads/request-url") && method === "POST") {
        return jsonResponse({
          uploadURL: "https://storage.example.test/upload/abc",
          objectPath: "logos/acme.svg",
        });
      }
      if (url.startsWith("https://storage.example.test/upload") && method === "PUT") {
        return new Response(null, { status: 200 });
      }
      if (url.endsWith("/api/auth/companies/current/logo") && method === "POST") {
        return jsonResponse({ logoUrl: "/logos/acme.svg" });
      }

      return jsonResponse({});
    });
    const previousFetch = (globalThis as { fetch?: typeof fetch }).fetch;
    (globalThis as { fetch: typeof fetch }).fetch = fetchMock as unknown as typeof fetch;

    try {
      const memory = memoryLocation({ path: "/settings" });
      render(
        <LanguageProvider>
          <Router hook={memory.hook as unknown as Parameters<typeof Router>[0]["hook"]}>
            <Settings />
          </Router>
        </LanguageProvider>,
      );

      // The hidden <input type="file"> is the one with the SVG-aware accept
      // attribute. Driving it directly skips the visible "Upload Logo" button.
      const fileInput = document.querySelector(
        'input[type="file"][accept*="svg"]',
      ) as HTMLInputElement | null;
      expect(fileInput).not.toBeNull();

      const svgFile = new File(
        ['<svg xmlns="http://www.w3.org/2000/svg"/>'],
        "vector-mark.svg",
        { type: "image/svg+xml" },
      );

      await act(async () => {
        fireEvent.change(fileInput!, { target: { files: [svgFile] } });
      });

      // The presign request should have been made with the SVG's contentType,
      // proving the upload pipeline ran without going through the crop step.
      await waitFor(() => {
        const presign = seen.find(
          (r) => r.url.endsWith("/api/storage/uploads/request-url") && r.method === "POST",
        );
        expect(presign).toBeTruthy();
        expect((presign!.body as { contentType: string }).contentType).toBe("image/svg+xml");
      });

      // And the save endpoint should ultimately get a POST with the SVG mime,
      // mirroring what happens when the user picks an SVG in production.
      await waitFor(() => {
        const save = seen.find(
          (r) =>
            r.url.endsWith("/api/auth/companies/current/logo") && r.method === "POST",
        );
        expect(save).toBeTruthy();
        expect((save!.body as { contentType: string }).contentType).toBe("image/svg+xml");
      });

      // Crucially, the crop dialog must never have opened — its title is the
      // most stable proof that the modal mounted.
      expect(screen.queryByText("Position your logo")).toBeNull();
    } finally {
      if (previousFetch) {
        (globalThis as { fetch: typeof fetch }).fetch = previousFetch;
      } else {
        delete (globalThis as { fetch?: typeof fetch }).fetch;
      }
    }
  });
});

describe("LogoCropDialog pan clamping", () => {
  it("clamps drag offsets so the image cannot be pulled outside the viewport", async () => {
    render(
      <LogoCropDialog
        file={makeFile("image/png", "wide.png")}
        open
        onCancel={vi.fn()}
        onConfirm={vi.fn()}
      />,
    );

    // At zoom=1 the component picks a baseScale that exactly fits the image
    // into the 320px viewport, so the displayed image is the same size as the
    // viewport and there is *no* room to pan in either axis (maxX = maxY = 0).
    // Any drag, no matter how large, must therefore clamp the offset back to 0.
    const img = (await loadImageInDialog(400, 400)) as HTMLImageElement;

    const dragSurface = img.parentElement as HTMLElement;
    expect(dragSurface).toBeTruthy();

    await act(async () => {
      fireEvent.pointerDown(dragSurface, { pointerId: 1, clientX: 100, clientY: 100 });
      fireEvent.pointerMove(dragSurface, { pointerId: 1, clientX: 600, clientY: 700 });
      fireEvent.pointerUp(dragSurface, { pointerId: 1, clientX: 600, clientY: 700 });
    });

    // The component sets transform as:
    //   translate(-50%, -50%) translate(${offset.x}px, ${offset.y}px) scale(...)
    // We assert the inner translate is clamped to (0, 0) — confirming the
    // image stayed centered despite the large drag deltas.
    expect(img.style.transform).toMatch(/translate\(0px, 0px\)/);
    expect(img.style.transform).not.toMatch(/translate\(500px/);
    expect(img.style.transform).not.toMatch(/translate\(\s*-?\d*[1-9]\d*px,\s*-?\d*[1-9]\d*px\)$/);
  });
});
