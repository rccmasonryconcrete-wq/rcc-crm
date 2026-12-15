/**
 * Safely read a fetch Response body as JSON.
 *
 * Returns null when the body is not JSON (wrong content-type or a parse
 * failure) instead of throwing. This prevents browser-native parse errors
 * (e.g. Safari's "The string did not match the expected pattern") from
 * leaking to the user when the server returns an HTML error page.
 */
export async function readJsonSafe(
  res: Response,
): Promise<Record<string, unknown> | null> {
  const contentType = res.headers.get("content-type") ?? "";
  if (!contentType.toLowerCase().includes("application/json")) return null;
  try {
    const data: unknown = await res.json();
    return typeof data === "object" && data !== null
      ? (data as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/** Extract a string `error` field from a safely-parsed JSON body, if any. */
export function errorMessageFrom(data: Record<string, unknown> | null): string | null {
  return data && typeof data.error === "string" && data.error ? data.error : null;
}
