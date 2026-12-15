import { describe, it, expect, beforeEach, vi } from "vitest";

vi.mock("@workspace/db", async () => {
  const actual = await vi.importActual<typeof import("@workspace/db")>("@workspace/db");
  const { mockDb } = await import("../test/dbMock");
  return { ...actual, db: mockDb };
});

process.env.MARKETING_TOKEN_KEY = "test-marketing-token-key";
process.env.LINKEDIN_CLIENT_ID = "li-client";
process.env.LINKEDIN_CLIENT_SECRET = "li-secret";
process.env.META_APP_ID = "meta-app";
process.env.META_APP_SECRET = "meta-secret";

import { ensureLinkedinAccessToken, ensureMetaUserToken } from "./marketingSocial";
import { encryptToken, decryptToken } from "./marketingCrypto";
import { queueDbResults, resetDbQueue, dbOperations } from "../test/dbMock";
import type { MarketingToken } from "@workspace/db";

const fetchMock = vi.fn<(...args: any[]) => any>();
vi.stubGlobal("fetch", fetchMock);

function jsonResponse(body: unknown, ok = true, status = 200) {
  return { ok, status, json: async () => body } as Response;
}

function linkedinToken(overrides: Partial<MarketingToken> = {}): MarketingToken {
  return {
    id: 1,
    companyId: 42,
    platform: "linkedin",
    encryptedToken: encryptToken("old-access-token"),
    meta: {
      personUrn: "urn:li:person:abc",
      refreshTokenEnc: encryptToken("my-refresh-token"),
    },
    accountLabel: "RCC (LinkedIn Company Page)",
    expiresAt: new Date(Date.now() - 60_000), // already expired
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  } as MarketingToken;
}

beforeEach(() => {
  resetDbQueue();
  fetchMock.mockReset();
});

describe("marketing social token refresh", () => {
  it("returns the stored LinkedIn token untouched while it is still valid", async () => {
    const token = linkedinToken({ expiresAt: new Date(Date.now() + 60 * 60 * 1000) });
    const access = await ensureLinkedinAccessToken(token);
    expect(access).toBe("old-access-token");
    expect(fetchMock).not.toHaveBeenCalled();
    expect(dbOperations).toHaveLength(0);
  });

  it("refreshes an expired LinkedIn token with the encrypted refresh token and persists the rotation", async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        access_token: "new-access-token",
        expires_in: 3600,
        refresh_token: "rotated-refresh-token",
      }),
    );
    // saveToken → getToken select (existing row) → update
    const token = linkedinToken();
    queueDbResults([token]);

    const access = await ensureLinkedinAccessToken(token);
    expect(access).toBe("new-access-token");

    // The refresh grant was called with the decrypted refresh token.
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toContain("linkedin.com/oauth/v2/accessToken");
    expect(String((init as RequestInit).body)).toContain("grant_type=refresh_token");
    expect(String((init as RequestInit).body)).toContain("my-refresh-token");

    // Persisted: new access token + rotated refresh token, both encrypted.
    const update = dbOperations.find((o) => o.method === "update");
    const set = update?.setArgs?.[0] as Record<string, any>;
    expect(decryptToken(set.encryptedToken)).toBe("new-access-token");
    expect(decryptToken(set.meta.refreshTokenEnc)).toBe("rotated-refresh-token");
    expect(set.expiresAt).toBeInstanceOf(Date);
  });

  it("fails with a reconnect message when expired and no refresh token is stored", async () => {
    const token = linkedinToken({ meta: { personUrn: "urn:li:person:abc" } });
    await expect(ensureLinkedinAccessToken(token)).rejects.toThrow(/reconnect LinkedIn/i);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("re-exchanges a near-expiry Meta user token and persists the new one", async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({ access_token: "fresh-meta-token", expires_in: 5183944 }),
    );
    const token = linkedinToken({
      platform: "meta",
      encryptedToken: encryptToken("stale-meta-token"),
      meta: { pageId: "p1" },
    });
    queueDbResults([token]);

    const access = await ensureMetaUserToken(token);
    expect(access).toBe("fresh-meta-token");
    expect(String(fetchMock.mock.calls[0][0])).toContain("grant_type=fb_exchange_token");

    const update = dbOperations.find((o) => o.method === "update");
    const set = update?.setArgs?.[0] as Record<string, any>;
    expect(decryptToken(set.encryptedToken)).toBe("fresh-meta-token");
  });
});
