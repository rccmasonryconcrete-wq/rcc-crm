import { parentPort } from "node:worker_threads";
// Note: the explicit `.ts` extension is required because the tsx loader
// running inside a worker thread does NOT auto-resolve extensionless or
// `.js` → `.ts` imports the way it does on the main thread. esbuild handles
// `.ts` imports natively at bundle time, so this also works in production.
import { generateQuotePdf, type QuotePdfData } from "../lib/quotePdf.ts";

if (!parentPort) {
  throw new Error("quotePdfWorker must be spawned as a worker thread");
}

const port = parentPort;

interface JobMessage {
  id: number;
  payload: QuotePdfData;
}

// Long-lived job loop: the parent (runInWorker) reuses this worker across
// many requests, sending one `{ id, payload }` message per job. We respond
// with `{ id, ok, result }` (or `{ id, ok: false, error }`) so the parent
// can route each reply back to the correct caller.
port.on("message", async (msg: JobMessage) => {
  const { id, payload } = msg;
  try {
    const buffer = await generateQuotePdf(payload);
    // Transfer the underlying ArrayBuffer to avoid a structured-clone copy
    // of the (potentially multi-MB) PDF across the thread boundary. Node's
    // Buffer is always backed by an ArrayBuffer (never SharedArrayBuffer),
    // so the cast through `unknown` here is safe.
    const ab = buffer.buffer as unknown as ArrayBuffer;
    port.postMessage({ id, ok: true, result: buffer }, [ab]);
  } catch (err) {
    port.postMessage({
      id,
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    });
  }
});
