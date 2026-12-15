// Shared helper for opening/downloading a document streamed by the API
// (company insurance docs, worker tax forms, etc.).
//
// The View/Download actions used to be plain anchor tags pointed straight
// at the streaming endpoint. Two problems with that:
//   1. When the underlying file is missing the server returns a friendly
//      404, but that only showed up in the freshly-opened browser tab —
//      the CRM tab itself gave no feedback.
//   2. A raw anchor navigation relies on the ambient session cookie
//      surviving the new-tab / installed-PWA boundary. In a standalone
//      PWA (or when the app is embedded) that hand-off can drop the
//      session, so the streaming endpoint sees an unauthenticated request,
//      clears the stale cookie (logging the admin out) and the SPA
//      fallback renders its own 404 page.
// This helper instead fetches the document with the *current document's*
// credentials (admin cookie via `credentials: "include"`, or the global
// worker-token fetch wrapper / `?token=` query), so auth is guaranteed,
// surfaces a missing file as an in-app toast, and only then hands the
// bytes to the browser to view or download.

export interface OpenServerDocParams {
  url: string;
  // When true, save the file instead of opening it inline.
  download?: boolean;
  // Used as the saved file name for downloads.
  fileName?: string | null;
  // Extra fetch options (credentials / headers). Admin pages pass
  // `credentials: "include"`; the worker portal carries its token in the
  // URL query string so it needs nothing here.
  fetchInit?: RequestInit;
}

export interface OpenServerDocResult {
  ok: boolean;
  // Populated when ok === false: the server's human-readable reason when
  // available (matching the API wording), otherwise a generic fallback.
  message?: string;
}

const UNAVAILABLE_FALLBACK =
  "This document is no longer available — please re-upload it.";

export interface FetchServerDocBlobResult {
  ok: boolean;
  // Populated when ok === true. Caller owns the object URL and must
  // revoke it (URL.revokeObjectURL) when done with it.
  blobUrl?: string;
  contentType?: string;
  // Populated when ok === false (same wording rules as openServerDoc).
  message?: string;
}

// Fetch an auth-gated document in-context and hand back a blob object URL
// for *inline* rendering (modal <img> / <iframe> previews). Same rationale
// as openServerDoc — never point an iframe/img straight at the streaming
// endpoint, since that request may run in a context that drops the session
// (installed PWA / embedded webview), logging the user out and rendering
// the SPA 404 inside the preview.
export async function fetchServerDocBlob(
  url: string,
  fetchInit?: RequestInit,
): Promise<FetchServerDocBlobResult> {
  try {
    const res = await fetch(url, {
      ...fetchInit,
      method: "GET",
      headers: { Accept: "application/json", ...(fetchInit?.headers ?? {}) },
    });
    if (!res.ok) {
      let message = UNAVAILABLE_FALLBACK;
      try {
        const data = (await res.json()) as { error?: unknown };
        if (typeof data.error === "string" && data.error.trim()) {
          message = data.error;
        }
      } catch {
        /* non-JSON error body; keep the fallback message */
      }
      return { ok: false, message };
    }
    const contentType = res.headers.get("Content-Type") ?? "";
    const blob = await res.blob();
    return { ok: true, blobUrl: URL.createObjectURL(blob), contentType };
  } catch {
    return { ok: false, message: UNAVAILABLE_FALLBACK };
  }
}

export async function openServerDoc(
  params: OpenServerDocParams,
): Promise<OpenServerDocResult> {
  const { url, download, fileName, fetchInit } = params;

  // For inline viewing we must open the tab *synchronously*, inside the
  // click handler's user-gesture, or popup blockers will swallow it once
  // we await the fetch below. Downloads don't open a tab.
  const viewerWindow = download ? null : window.open("", "_blank");
  if (viewerWindow) {
    try {
      viewerWindow.opener = null;
    } catch {
      /* some browsers disallow assigning opener; safe to ignore */
    }
  }

  try {
    const res = await fetch(url, {
      ...fetchInit,
      method: "GET",
      // Ask for JSON so the 404 path returns the API's structured error
      // (rather than the HTML fallback) and we can echo its wording.
      headers: { Accept: "application/json", ...(fetchInit?.headers ?? {}) },
    });

    if (!res.ok) {
      viewerWindow?.close();
      let message = UNAVAILABLE_FALLBACK;
      try {
        const data = (await res.json()) as { error?: unknown };
        if (typeof data.error === "string" && data.error.trim()) {
          message = data.error;
        }
      } catch {
        /* non-JSON error body; keep the fallback message */
      }
      return { ok: false, message };
    }

    const blob = await res.blob();
    const blobUrl = URL.createObjectURL(blob);

    if (download) {
      const a = document.createElement("a");
      a.href = blobUrl;
      a.download = (fileName ?? "").trim() || "document";
      document.body.appendChild(a);
      a.click();
      a.remove();
      // Give the download a moment to start before releasing the blob.
      setTimeout(() => URL.revokeObjectURL(blobUrl), 10_000);
    } else if (viewerWindow) {
      viewerWindow.location.href = blobUrl;
      // The tab needs the blob URL alive while it loads/renders; revoke
      // well after it's had a chance to read it.
      setTimeout(() => URL.revokeObjectURL(blobUrl), 60_000);
    } else {
      // Popup was blocked and this wasn't a download — fall back to a
      // same-tab navigation to the already-fetched bytes (the blob URL),
      // NOT the raw endpoint. Re-navigating to `url` would issue a second
      // request in a fresh context that may not carry auth — the exact
      // failure this helper exists to avoid.
      window.location.href = blobUrl;
      setTimeout(() => URL.revokeObjectURL(blobUrl), 60_000);
    }

    return { ok: true };
  } catch {
    viewerWindow?.close();
    return { ok: false, message: UNAVAILABLE_FALLBACK };
  }
}
