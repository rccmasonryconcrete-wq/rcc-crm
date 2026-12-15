import { db, marketingTokensTable, type MarketingToken } from "@workspace/db";
import { and, eq } from "drizzle-orm";
import { encryptToken, decryptToken } from "./marketingCrypto";

// Social platform OAuth + publishing for the Marketing tab.
//
// Two providers:
//  - "meta": one Facebook Login covers both the Facebook Page and the
//    Instagram Business account linked to it (Meta Graph API).
//  - "linkedin": LinkedIn OAuth w/ w_member_social (posts as the member) —
//    org posting requires a LinkedIn-approved app, so we post to the
//    authenticated member's feed by default and use the org URN when the
//    token metadata carries one.
//
// App credentials come from env secrets; when absent the platform reports
// "not configured" and the UI shows setup instructions instead of a
// Connect button. Access tokens are AES-256-GCM encrypted at rest.

const GRAPH = "https://graph.facebook.com/v21.0";

// Refresh a token this long before its recorded expiry.
const EXPIRY_SKEW_MS = 5 * 60 * 1000;

function tokenExpired(token: MarketingToken): boolean {
  return !!token.expiresAt && new Date(token.expiresAt).getTime() - EXPIRY_SKEW_MS <= Date.now();
}

// Structured connect failures so the UI can show specific guidance
// instead of a generic toast.
export type MetaConnectErrorCode =
  | "no_pages"
  | "permissions_declined"
  | "not_configured"
  | "no_pending_selection"
  | "page_not_found"
  | "oauth_failed";

export class MetaConnectError extends Error {
  code: MetaConnectErrorCode;
  constructor(code: MetaConnectErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

export interface MetaPageCandidate {
  id: string;
  name: string;
  igLinked: boolean;
}

/**
 * True when the meta token row is only a pending page selection (multi-Page
 * account, user hasn't picked one yet) rather than a finished connection.
 */
export function metaPendingPages(token: MarketingToken | null): MetaPageCandidate[] {
  const raw = token?.meta?.pendingPages;
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as MetaPageCandidate[];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

/**
 * True when the stored Meta connection can no longer publish and the user
 * must go through OAuth again: the user token is fully expired and no
 * non-expiring page token was captured.
 */
export function metaNeedsReconnect(token: MarketingToken | null): boolean {
  if (!token) return false;
  if (token.meta?.pageTokenEnc) return false;
  return !!token.expiresAt && new Date(token.expiresAt).getTime() <= Date.now();
}

export function metaConfigured(): boolean {
  return !!(process.env.META_APP_ID && process.env.META_APP_SECRET);
}
export function linkedinConfigured(): boolean {
  return !!(process.env.LINKEDIN_CLIENT_ID && process.env.LINKEDIN_CLIENT_SECRET);
}

export async function getToken(
  companyId: number,
  platform: "meta" | "linkedin",
): Promise<MarketingToken | null> {
  const rows = await db
    .select()
    .from(marketingTokensTable)
    .where(and(eq(marketingTokensTable.companyId, companyId), eq(marketingTokensTable.platform, platform)))
    .limit(1);
  return rows[0] ?? null;
}

export async function saveToken(opts: {
  companyId: number;
  platform: "meta" | "linkedin";
  accessToken: string;
  meta: Record<string, string>;
  accountLabel: string | null;
  expiresAt: Date | null;
}): Promise<void> {
  const encrypted = encryptToken(opts.accessToken);
  const existing = await getToken(opts.companyId, opts.platform);
  if (existing) {
    await db
      .update(marketingTokensTable)
      .set({
        encryptedToken: encrypted,
        meta: opts.meta,
        accountLabel: opts.accountLabel,
        expiresAt: opts.expiresAt,
        updatedAt: new Date(),
      })
      .where(eq(marketingTokensTable.id, existing.id));
  } else {
    await db.insert(marketingTokensTable).values({
      companyId: opts.companyId,
      platform: opts.platform,
      encryptedToken: encrypted,
      meta: opts.meta,
      accountLabel: opts.accountLabel,
      expiresAt: opts.expiresAt,
    });
  }
}

export async function deleteToken(companyId: number, platform: "meta" | "linkedin"): Promise<void> {
  await db
    .delete(marketingTokensTable)
    .where(and(eq(marketingTokensTable.companyId, companyId), eq(marketingTokensTable.platform, platform)));
}

async function graphFetch(path: string, init?: RequestInit): Promise<any> {
  const res = await fetch(`${GRAPH}${path}`, init);
  const data = (await res.json().catch(() => ({}))) as any;
  if (!res.ok || data?.error) {
    const msg = data?.error?.message || `Graph API error (${res.status})`;
    throw new Error(msg);
  }
  return data;
}

// --- Meta OAuth -------------------------------------------------------

export function metaAuthUrl(redirectUri: string, state: string): string {
  const params = new URLSearchParams({
    client_id: process.env.META_APP_ID!,
    redirect_uri: redirectUri,
    state,
    scope:
      "pages_show_list,pages_manage_posts,pages_read_engagement,instagram_basic,instagram_content_publish,business_management",
    response_type: "code",
  });
  return `https://www.facebook.com/v21.0/dialog/oauth?${params.toString()}`;
}

interface GraphPage {
  id: string;
  name?: string;
  access_token?: string;
  instagram_business_account?: { id?: string };
}

// Build the persisted meta record + human label for a chosen Page.
function finalizeMetaPage(page: GraphPage): { meta: Record<string, string>; label: string } {
  const meta: Record<string, string> = {
    pageId: page.id,
    pageName: page.name ?? "",
  };
  // Page tokens derived from long-lived user tokens do not expire. Like
  // the user token, the page token is AES-256-GCM encrypted at rest —
  // never stored plaintext in the meta JSON.
  if (page.access_token) {
    meta.pageTokenEnc = encryptToken(page.access_token);
  }
  if (page.instagram_business_account?.id) {
    meta.igUserId = page.instagram_business_account.id;
  }
  const label = meta.igUserId
    ? `${page.name} (Facebook + Instagram)`
    : `${page.name} (Facebook only — no linked Instagram Business account)`;
  return { meta, label };
}

async function fetchManagedPages(userToken: string): Promise<GraphPage[]> {
  const pages = await graphFetch(
    `/me/accounts?fields=id,name,access_token,instagram_business_account&access_token=${encodeURIComponent(userToken)}`,
  );
  return (pages?.data ?? []) as GraphPage[];
}

/**
 * Exchange the OAuth code, upgrade to a long-lived user token, and resolve
 * the managed Facebook Pages. With exactly one Page the connection is
 * finalized immediately (page token + linked IG business account persisted,
 * everything encrypted). With multiple Pages the candidates are stored on
 * the token row as a pending selection and the caller must follow up with
 * selectMetaPage().
 */
export async function completeMetaConnect(opts: {
  companyId: number;
  code: string;
  redirectUri: string;
}): Promise<{ label: string; pendingPages?: MetaPageCandidate[] }> {
  const tokenData = await graphFetch(
    `/oauth/access_token?client_id=${process.env.META_APP_ID}&client_secret=${process.env.META_APP_SECRET}&redirect_uri=${encodeURIComponent(opts.redirectUri)}&code=${encodeURIComponent(opts.code)}`,
  );
  const longLived = await graphFetch(
    `/oauth/access_token?grant_type=fb_exchange_token&client_id=${process.env.META_APP_ID}&client_secret=${process.env.META_APP_SECRET}&fb_exchange_token=${encodeURIComponent(tokenData.access_token)}`,
  );
  const userToken: string = longLived.access_token;
  const expiresAt = longLived.expires_in
    ? new Date(Date.now() + Number(longLived.expires_in) * 1000)
    : null;

  const pages = await fetchManagedPages(userToken);
  if (pages.length === 0) {
    throw new MetaConnectError(
      "no_pages",
      "No Facebook Page found on this account. The Meta login must manage the company Facebook Page.",
    );
  }
  if (pages.length > 1) {
    // Persist only the user token + candidate list (no page picked yet);
    // the page token is re-fetched at selection time so nothing sensitive
    // sits in the pending record beyond the encrypted user token.
    const candidates: MetaPageCandidate[] = pages.map((p) => ({
      id: p.id,
      name: p.name ?? p.id,
      igLinked: !!p.instagram_business_account?.id,
    }));
    await saveToken({
      companyId: opts.companyId,
      platform: "meta",
      accessToken: userToken,
      meta: { pendingPages: JSON.stringify(candidates) },
      accountLabel: null,
      expiresAt,
    });
    return { label: "", pendingPages: candidates };
  }

  const { meta, label } = finalizeMetaPage(pages[0]!);
  await saveToken({
    companyId: opts.companyId,
    platform: "meta",
    accessToken: userToken,
    meta,
    accountLabel: label,
    expiresAt,
  });
  return { label };
}

/**
 * Finish a pending multi-Page connection: re-fetch the managed Pages with
 * the stored user token, pick the requested one, and persist its page token
 * + linked Instagram account.
 */
export async function selectMetaPage(companyId: number, pageId: string): Promise<{ label: string }> {
  const token = await getToken(companyId, "meta");
  if (!token || metaPendingPages(token).length === 0) {
    throw new MetaConnectError(
      "no_pending_selection",
      "There is no pending Facebook Page selection — start the connection again.",
    );
  }
  const userToken = await ensureMetaUserToken(token);
  const pages = await fetchManagedPages(userToken);
  const page = pages.find((p) => p.id === pageId);
  if (!page) {
    throw new MetaConnectError(
      "page_not_found",
      "That Facebook Page is no longer available on this Meta account — reconnect and pick again.",
    );
  }
  const { meta, label } = finalizeMetaPage(page);
  await saveToken({
    companyId,
    platform: "meta",
    accessToken: userToken,
    meta,
    accountLabel: label,
    expiresAt: token.expiresAt,
  });
  return { label };
}

// --- LinkedIn OAuth ---------------------------------------------------

export function linkedinAuthUrl(redirectUri: string, state: string): string {
  const params = new URLSearchParams({
    response_type: "code",
    client_id: process.env.LINKEDIN_CLIENT_ID!,
    redirect_uri: redirectUri,
    state,
    // Org scopes let us discover + post to the RCC Company Page; member
    // scopes are the fallback when the app/user has no org admin role.
    scope: "openid profile w_member_social w_organization_social r_organization_admin",
  });
  return `https://www.linkedin.com/oauth/v2/authorization?${params.toString()}`;
}

export async function completeLinkedinConnect(opts: {
  companyId: number;
  code: string;
  redirectUri: string;
}): Promise<{ label: string }> {
  const body = new URLSearchParams({
    grant_type: "authorization_code",
    code: opts.code,
    redirect_uri: opts.redirectUri,
    client_id: process.env.LINKEDIN_CLIENT_ID!,
    client_secret: process.env.LINKEDIN_CLIENT_SECRET!,
  });
  const tokenRes = await fetch("https://www.linkedin.com/oauth/v2/accessToken", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: body.toString(),
  });
  const tokenData = (await tokenRes.json().catch(() => ({}))) as any;
  if (!tokenRes.ok || !tokenData.access_token) {
    throw new Error(tokenData.error_description || `LinkedIn token exchange failed (${tokenRes.status})`);
  }
  const accessToken: string = tokenData.access_token;
  const expiresAt = tokenData.expires_in
    ? new Date(Date.now() + Number(tokenData.expires_in) * 1000)
    : null;

  const meRes = await fetch("https://api.linkedin.com/v2/userinfo", {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  const me = (await meRes.json().catch(() => ({}))) as any;
  if (!meRes.ok || !me.sub) {
    throw new Error("LinkedIn profile lookup failed after connect");
  }
  // Discover the Company Page: list orgs where the member is an approved
  // ADMINISTRATOR and post as the first one. Posting to the Company Page
  // is the required default; the member feed is only a fallback when the
  // account administers no organization.
  const meta: Record<string, string> = { personUrn: `urn:li:person:${me.sub}` };
  // Persist the refresh token (AES-256-GCM encrypted, like everything in
  // this table) so expired access tokens can be renewed without a manual
  // reconnect. LinkedIn only issues one when the app has the refresh
  // grant enabled.
  if (tokenData.refresh_token) {
    meta.refreshTokenEnc = encryptToken(tokenData.refresh_token);
    if (tokenData.refresh_token_expires_in) {
      meta.refreshExpiresAt = new Date(
        Date.now() + Number(tokenData.refresh_token_expires_in) * 1000,
      ).toISOString();
    }
  }
  let label = me.name ? `${me.name} (LinkedIn member feed)` : "LinkedIn member feed";
  try {
    const aclRes = await fetch(
      "https://api.linkedin.com/v2/organizationAcls?q=roleAssignee&role=ADMINISTRATOR&state=APPROVED&projection=(elements*(organization))",
      {
        headers: {
          Authorization: `Bearer ${accessToken}`,
          "X-Restli-Protocol-Version": "2.0.0",
        },
      },
    );
    const acls = (await aclRes.json().catch(() => ({}))) as any;
    const orgUrn: string | undefined = aclRes.ok ? acls?.elements?.[0]?.organization : undefined;
    if (orgUrn) {
      meta.orgUrn = orgUrn;
      let orgName = "";
      const orgId = orgUrn.split(":").pop();
      const orgRes = await fetch(`https://api.linkedin.com/v2/organizations/${orgId}`, {
        headers: {
          Authorization: `Bearer ${accessToken}`,
          "X-Restli-Protocol-Version": "2.0.0",
        },
      });
      const org = (await orgRes.json().catch(() => ({}))) as any;
      if (orgRes.ok && org?.localizedName) orgName = org.localizedName;
      label = orgName ? `${orgName} (LinkedIn Company Page)` : "LinkedIn Company Page";
    }
  } catch {
    // Org lookup is best-effort — fall back to the member feed.
  }
  await saveToken({
    companyId: opts.companyId,
    platform: "linkedin",
    accessToken,
    meta,
    accountLabel: label,
    expiresAt,
  });
  return { label };
}

// --- Token refresh ----------------------------------------------------

/**
 * Return a valid Meta user access token, refreshing (re-exchanging for a
 * new long-lived token) and persisting it when the stored one is near
 * expiry. Meta has no refresh_token grant — long-lived tokens are renewed
 * via fb_exchange_token while still valid; once fully expired the user
 * must reconnect.
 */
export async function ensureMetaUserToken(token: MarketingToken): Promise<string> {
  const current = decryptToken(token.encryptedToken);
  if (!tokenExpired(token)) return current;
  const refreshed = await graphFetch(
    `/oauth/access_token?grant_type=fb_exchange_token&client_id=${process.env.META_APP_ID}&client_secret=${process.env.META_APP_SECRET}&fb_exchange_token=${encodeURIComponent(current)}`,
  ).catch((err: unknown) => {
    throw new Error(
      `The Meta connection has expired and could not be refreshed (${err instanceof Error ? err.message : "unknown error"}). Reconnect Meta in Platform Connections.`,
    );
  });
  const expiresAt = refreshed.expires_in
    ? new Date(Date.now() + Number(refreshed.expires_in) * 1000)
    : null;
  await saveToken({
    companyId: token.companyId,
    platform: "meta",
    accessToken: refreshed.access_token,
    meta: (token.meta ?? {}) as Record<string, string>,
    accountLabel: token.accountLabel,
    expiresAt,
  });
  return refreshed.access_token as string;
}

/**
 * Return a valid LinkedIn access token, using the encrypted-at-rest
 * refresh token to renew (and persist) it when the access token is near
 * expiry.
 */
export async function ensureLinkedinAccessToken(token: MarketingToken): Promise<string> {
  if (!tokenExpired(token)) return decryptToken(token.encryptedToken);
  const refreshEnc = token.meta?.refreshTokenEnc;
  if (!refreshEnc) {
    throw new Error(
      "The LinkedIn access token has expired and no refresh token is available — reconnect LinkedIn in Platform Connections.",
    );
  }
  const body = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: decryptToken(refreshEnc),
    client_id: process.env.LINKEDIN_CLIENT_ID!,
    client_secret: process.env.LINKEDIN_CLIENT_SECRET!,
  });
  const res = await fetch("https://www.linkedin.com/oauth/v2/accessToken", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: body.toString(),
  });
  const data = (await res.json().catch(() => ({}))) as any;
  if (!res.ok || !data.access_token) {
    throw new Error(
      data.error_description ||
        `LinkedIn token refresh failed (${res.status}) — reconnect LinkedIn in Platform Connections.`,
    );
  }
  const meta = { ...((token.meta ?? {}) as Record<string, string>) };
  if (data.refresh_token) meta.refreshTokenEnc = encryptToken(data.refresh_token);
  await saveToken({
    companyId: token.companyId,
    platform: "linkedin",
    accessToken: data.access_token,
    meta,
    accountLabel: token.accountLabel,
    expiresAt: data.expires_in ? new Date(Date.now() + Number(data.expires_in) * 1000) : null,
  });
  return data.access_token as string;
}

// --- Publishing -------------------------------------------------------

export interface PublishResult {
  ok: boolean;
  // "manual" = platform refused a text-only post; the reviewer should
  // copy the content and post it by hand (Instagram fallback per spec).
  manual?: boolean;
  error?: string;
}

export async function publishFacebookPost(companyId: number, message: string): Promise<PublishResult> {
  const token = await getToken(companyId, "meta");
  if (!token) return { ok: false, error: "Facebook is not connected. Connect Meta in Platform Connections." };
  const pageId = token.meta?.pageId;
  if (!pageId) return { ok: false, error: "No Facebook Page linked to the Meta connection." };
  try {
    // Page tokens derived from long-lived user tokens don't expire; the
    // user-token fallback goes through the refresh path.
    const pageToken = token.meta?.pageTokenEnc
      ? decryptToken(token.meta.pageTokenEnc)
      : await ensureMetaUserToken(token);
    await graphFetch(`/${pageId}/feed`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message, access_token: pageToken }),
    });
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : "Facebook publish failed" };
  }
}

export async function publishInstagramPost(companyId: number, caption: string): Promise<PublishResult> {
  const token = await getToken(companyId, "meta");
  if (!token) return { ok: false, error: "Instagram is not connected. Connect Meta in Platform Connections." };
  const igUserId = token.meta?.igUserId;
  if (!igUserId) {
    return {
      ok: false,
      manual: true,
      error: "No Instagram Business account is linked to the connected Facebook Page — copy the caption and post manually.",
    };
  }
  try {
    const pageToken = token.meta?.pageTokenEnc
      ? decryptToken(token.meta.pageTokenEnc)
      : await ensureMetaUserToken(token);
    // Instagram's content-publishing API requires media; text-only feed
    // posts are not supported. Attempt a media container without media to
    // surface the platform error, then fall back to manual posting.
    const container = await graphFetch(`/${igUserId}/media`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ caption, access_token: pageToken }),
    });
    await graphFetch(`/${igUserId}/media_publish`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ creation_id: container.id, access_token: pageToken }),
    });
    return { ok: true };
  } catch (err) {
    // Expected for text-only posts: Instagram requires an image/video.
    return {
      ok: false,
      manual: true,
      error:
        "Instagram requires an image or video for API publishing — copy the caption and post it manually from the Instagram app.",
    };
  }
}

export async function publishLinkedinPost(companyId: number, text: string): Promise<PublishResult> {
  const token = await getToken(companyId, "linkedin");
  if (!token) return { ok: false, error: "LinkedIn is not connected. Connect LinkedIn in Platform Connections." };
  const author = token.meta?.orgUrn || token.meta?.personUrn;
  if (!author) return { ok: false, error: "LinkedIn connection is missing an author URN — reconnect LinkedIn." };
  try {
    const accessToken = await ensureLinkedinAccessToken(token);
    const res = await fetch("https://api.linkedin.com/v2/ugcPosts", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json",
        "X-Restli-Protocol-Version": "2.0.0",
      },
      body: JSON.stringify({
        author,
        lifecycleState: "PUBLISHED",
        specificContent: {
          "com.linkedin.ugc.ShareContent": {
            shareCommentary: { text },
            shareMediaCategory: "NONE",
          },
        },
        visibility: { "com.linkedin.ugc.MemberNetworkVisibility": "PUBLIC" },
      }),
    });
    if (!res.ok) {
      const data = (await res.json().catch(() => ({}))) as any;
      throw new Error(data?.message || `LinkedIn publish failed (${res.status})`);
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : "LinkedIn publish failed" };
  }
}
