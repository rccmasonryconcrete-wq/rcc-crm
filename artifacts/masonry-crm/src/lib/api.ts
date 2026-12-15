// Small shared helpers for calling the api-server from pages that are not
// covered by the generated Orval client (e.g. the AI estimate + payroll
// draft endpoints). Mirrors the local helpers already used in job-folder.tsx
// so behavior (base path, credentials, error shape) stays consistent.
const BASE = import.meta.env.BASE_URL.replace(/\/$/, "");

async function readError(res: Response): Promise<string> {
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (typeof body.error === "string") return body.error;
  return `Request failed (${res.status})`;
}

export async function apiGet<T = unknown>(path: string): Promise<T> {
  const res = await fetch(`${BASE}/api${path}`, { credentials: "include" });
  if (!res.ok) throw new Error(await readError(res));
  return (await res.json().catch(() => ({}))) as T;
}

export async function apiSend<T = unknown>(
  path: string,
  method: "POST" | "PUT" | "PATCH" | "DELETE",
  payload?: unknown,
): Promise<T> {
  const res = await fetch(`${BASE}/api${path}`, {
    method,
    credentials: "include",
    headers: payload !== undefined ? { "Content-Type": "application/json" } : undefined,
    body: payload !== undefined ? JSON.stringify(payload) : undefined,
  });
  if (!res.ok) throw new Error(await readError(res));
  return (await res.json().catch(() => ({}))) as T;
}
