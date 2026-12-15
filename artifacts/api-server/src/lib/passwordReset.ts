import { randomBytes } from "crypto";
import { db, passwordResetTokensTable } from "@workspace/db";
import { and, eq, gt, isNull } from "drizzle-orm";
import { sha256Hex } from "./passwords";

// Self-service "forgot password" tokens for admin (users) and worker
// accounts. Raw tokens are 32 random bytes (hex); only the SHA-256 hash is
// persisted, so the database never contains a usable reset link. Tokens are
// single-use (used_at stamped atomically) and expire after RESET_TOKEN_TTL_MS.

export const RESET_TOKEN_TTL_MS = 60 * 60 * 1000; // 1 hour

export type ResetAccountType = "admin" | "worker";

export interface ResetTokenRow {
  id: number;
  accountType: ResetAccountType;
  accountId: string;
  email: string;
}

export async function createPasswordResetToken(opts: {
  accountType: ResetAccountType;
  accountId: string;
  email: string;
  now?: Date;
}): Promise<string> {
  const raw = randomBytes(32).toString("hex");
  const now = opts.now ?? new Date();
  await db.insert(passwordResetTokensTable).values({
    tokenHash: sha256Hex(raw),
    accountType: opts.accountType,
    accountId: opts.accountId,
    email: opts.email.trim().toLowerCase(),
    expiresAt: new Date(now.getTime() + RESET_TOKEN_TTL_MS),
  });
  return raw;
}

/**
 * Atomically redeem a reset token: stamps used_at only when the token is
 * unused and unexpired, and returns the matched row. The conditional UPDATE
 * means two concurrent redemptions can never both succeed. Returns null for
 * unknown, expired, or already-used tokens (callers must answer with the
 * same generic error for all three — no oracle).
 */
export async function consumePasswordResetToken(rawToken: string, now = new Date()): Promise<ResetTokenRow | null> {
  const trimmed = rawToken.trim();
  if (!/^[0-9a-f]{64}$/i.test(trimmed)) return null;
  const rows = await db
    .update(passwordResetTokensTable)
    .set({ usedAt: now })
    .where(and(
      eq(passwordResetTokensTable.tokenHash, sha256Hex(trimmed.toLowerCase())),
      isNull(passwordResetTokensTable.usedAt),
      gt(passwordResetTokensTable.expiresAt, now),
    ))
    .returning({
      id: passwordResetTokensTable.id,
      accountType: passwordResetTokensTable.accountType,
      accountId: passwordResetTokensTable.accountId,
      email: passwordResetTokensTable.email,
    });
  const row = rows[0];
  if (!row) return null;
  if (row.accountType !== "admin" && row.accountType !== "worker") return null;
  return row as ResetTokenRow;
}

/**
 * Invalidate any still-pending reset tokens for an account (called after a
 * successful reset so older emailed links die immediately).
 */
export async function invalidateOutstandingResetTokens(accountType: ResetAccountType, accountId: string, now = new Date()): Promise<void> {
  await db
    .update(passwordResetTokensTable)
    .set({ usedAt: now })
    .where(and(
      eq(passwordResetTokensTable.accountType, accountType),
      eq(passwordResetTokensTable.accountId, accountId),
      isNull(passwordResetTokensTable.usedAt),
    ));
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * Sends the reset email via Outlook (same sender as every other CRM email).
 * Best-effort from the caller's point of view: the forgot-password route
 * answers the same generic success whether or not this throws (it logs
 * instead), so the endpoint is not an account oracle and a mail outage never
 * 500s the form.
 */
export async function sendPasswordResetEmail(opts: {
  to: string;
  resetUrl: string;
  accountType: ResetAccountType;
}): Promise<void> {
  const { sendOutlookEmail } = await import("./outlookClient");

  const portalLabel = opts.accountType === "admin" ? "admin" : "Worker Portal";
  const subject = "Reset your password";
  const htmlBody = `
    <div style="font-family: Arial, Helvetica, sans-serif; color: #1a1a1a; line-height: 1.6; max-width: 560px; margin: 0 auto;">
      <p>Hi,</p>
      <p>We received a request to reset the password for your ${escapeHtml(portalLabel)} account (<strong>${escapeHtml(opts.to)}</strong>).</p>
      <p style="margin: 24px 0;">
        <a href="${escapeHtml(opts.resetUrl)}" style="background: #5C1A0B; color: #ffffff; padding: 12px 20px; border-radius: 8px; text-decoration: none; font-weight: bold;">Reset Password</a>
      </p>
      <p style="font-size: 13px; color: #555;">This link expires in 1 hour and can only be used once. If the button doesn't work, copy and paste this URL:</p>
      <p style="font-size: 13px; word-break: break-all;"><a href="${escapeHtml(opts.resetUrl)}">${escapeHtml(opts.resetUrl)}</a></p>
      <p style="font-size: 13px; color: #555;">If you didn't request this, you can safely ignore this email — your password will not change.</p>
    </div>
  `.trim();

  await sendOutlookEmail({
    to: opts.to,
    subject,
    html: htmlBody,
  });
}
