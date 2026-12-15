// Builds the externally-reachable base URL for public customer-facing links
// (signing pages, plat-of-survey upload pages) from the incoming request's
// forwarded headers. Shared so every flow that emails a public link builds
// it the same way.
export function getPublicBaseUrl(req: {
  headers: Record<string, string | string[] | undefined>;
}): string {
  const host = req.headers["x-forwarded-host"] || req.headers.host || "localhost";
  const proto = req.headers["x-forwarded-proto"] || "https";
  const hostStr = Array.isArray(host) ? host[0] : host;
  const protoStr = Array.isArray(proto) ? proto[0] : proto;
  return `${protoStr}://${hostStr}`;
}

// ---------------------------------------------------------------------------
// Trusted variant for authentication-bearing links (password reset).
//
// `getPublicBaseUrl` trusts Host / X-Forwarded-Host, which are
// request-controlled: an attacker requesting a password reset for a victim
// could smuggle their own host in and have the live reset token emailed as
// a link pointing at attacker.example.com. Links that carry credentials must
// therefore only ever use an allowlisted origin:
//   1. PUBLIC_APP_ORIGIN env var when set (canonical override),
//   2. the requested host IF it matches a Replit-provided domain
//      (REPLIT_DOMAINS / REPLIT_DEV_DOMAIN) or localhost,
//   3. otherwise the first Replit domain — never the untrusted header.
// ---------------------------------------------------------------------------

function replitDomains(): string[] {
  const out: string[] = [];
  for (const d of (process.env.REPLIT_DOMAINS ?? "").split(",")) {
    const t = d.trim().toLowerCase();
    if (t) out.push(t);
  }
  const dev = (process.env.REPLIT_DEV_DOMAIN ?? "").trim().toLowerCase();
  if (dev && !out.includes(dev)) out.push(dev);
  return out;
}

export function getTrustedPublicBaseUrl(req: {
  headers: Record<string, string | string[] | undefined>;
}): string {
  const configured = (process.env.PUBLIC_APP_ORIGIN ?? "").trim();
  if (configured) return configured.replace(/\/+$/, "");

  const domains = replitDomains();
  const rawHost = req.headers["x-forwarded-host"] || req.headers.host || "";
  const hostStr = (Array.isArray(rawHost) ? rawHost[0] : rawHost)?.trim().toLowerCase() ?? "";

  // Strictly parse the authority: hostname characters plus an optional
  // numeric port ONLY. Anything else (userinfo `@`, slashes, commas,
  // whitespace, IPv6 brackets, weird ports like `:443@evil`) is rejected
  // outright — otherwise `trusted.host:443@evil.example` would pass a
  // hostname check yet resolve to evil.example in the final URL. The URL is
  // then rebuilt from the PARSED pieces, never the raw header.
  const match = /^([a-z0-9][a-z0-9.-]*)(?::(\d{1,5}))?$/.exec(hostStr);
  if (match) {
    const hostname = match[1]!;
    const port = match[2];
    if (domains.includes(hostname)) {
      return port ? `https://${hostname}:${port}` : `https://${hostname}`;
    }
    if (hostname === "localhost" || hostname === "127.0.0.1") {
      return port ? `http://${hostname}:${port}` : `http://${hostname}`;
    }
  }
  if (domains.length > 0) return `https://${domains[0]}`;
  // Last resort (should not happen on Replit): a relative-safe localhost.
  return "http://localhost";
}
