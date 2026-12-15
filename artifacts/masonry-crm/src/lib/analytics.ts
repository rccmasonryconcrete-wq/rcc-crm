type AnalyticsData = Record<string, string | number | boolean>;

declare global {
  interface Window {
    umami?: {
      track(name: string, data?: AnalyticsData): void | Promise<unknown>;
    };
  }
}

/**
 * Use fixed event names and coarse categories only. Never pass customer data,
 * document IDs, signing tokens, URLs, form content, or error messages.
 * Replit supplies the tracker after analytics is enabled and the app published.
 */
export function trackEvent(name: string, data?: AnalyticsData): void {
  if (typeof window === "undefined") return;
  try {
    const result = window.umami?.track(name, data);
    if (result) void Promise.resolve(result).catch(() => {});
  } catch {
    // Analytics must never interrupt saving, sending, or signing.
  }
}