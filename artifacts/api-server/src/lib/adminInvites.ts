import { randomBytes } from "crypto";
import { db, adminInvitesTable } from "@workspace/db";
import { and, eq, gt, isNull, sql } from "drizzle-orm";
import { sha256Hex } from "./passwords";

// Admin teammate invites. Mirrors the forgot-password token pattern
// (passwordReset.ts): 32 random bytes travel only inside the emailed URL,
// only the SHA-256 hash is persisted, single-use is enforced by atomically
// stamping consumed_at.

export const INVITE_TOKEN_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days

export interface AdminInviteRow {
  id: number;
  companyId: number;
  email: string;
  name: string | null;
}

/** Mints a fresh invite row and returns the raw token for the emailed link. */
export async function createAdminInvite(opts: {
  companyId: number;
  email: string;
  name?: string | null;
  invitedByEmail?: string | null;
  now?: Date;
}): Promise<string> {
  const raw = randomBytes(32).toString("hex");
  const now = opts.now ?? new Date();
  await db.insert(adminInvitesTable).values({
    companyId: opts.companyId,
    email: opts.email.trim().toLowerCase(),
    name: opts.name?.trim() || null,
    tokenHash: sha256Hex(raw),
    invitedByEmail: opts.invitedByEmail?.trim().toLowerCase() || null,
    expiresAt: new Date(now.getTime() + INVITE_TOKEN_TTL_MS),
  });
  return raw;
}

/**
 * Re-mints the token on an existing pending invite (the raw token can't be
 * recovered from its hash) and extends the expiry. Scoped to the calling
 * admin's company; returns the invite row or null when the invite doesn't
 * exist, belongs to another company, or was already accepted.
 */
export async function remintAdminInvite(opts: {
  inviteId: number;
  companyId: number;
  now?: Date;
}): Promise<{ raw: string; row: AdminInviteRow } | null> {
  const raw = randomBytes(32).toString("hex");
  const now = opts.now ?? new Date();
  const rows = await db
    .update(adminInvitesTable)
    .set({ tokenHash: sha256Hex(raw), expiresAt: new Date(now.getTime() + INVITE_TOKEN_TTL_MS) })
    .where(and(
      eq(adminInvitesTable.id, opts.inviteId),
      eq(adminInvitesTable.companyId, opts.companyId),
      isNull(adminInvitesTable.consumedAt),
    ))
    .returning({
      id: adminInvitesTable.id,
      companyId: adminInvitesTable.companyId,
      email: adminInvitesTable.email,
      name: adminInvitesTable.name,
    });
  const row = rows[0];
  if (!row) return null;
  return { raw, row };
}

/**
 * Peek at an invite without consuming it (drives the accept page's initial
 * render). Returns null for unknown, expired, or already-used tokens.
 */
export async function peekAdminInvite(rawToken: string, now = new Date()): Promise<AdminInviteRow | null> {
  const trimmed = rawToken.trim();
  if (!/^[0-9a-f]{64}$/i.test(trimmed)) return null;
  const rows = await db
    .select({
      id: adminInvitesTable.id,
      companyId: adminInvitesTable.companyId,
      email: adminInvitesTable.email,
      name: adminInvitesTable.name,
    })
    .from(adminInvitesTable)
    .where(and(
      eq(adminInvitesTable.tokenHash, sha256Hex(trimmed.toLowerCase())),
      isNull(adminInvitesTable.consumedAt),
      gt(adminInvitesTable.expiresAt, now),
    ))
    .limit(1);
  return rows[0] ?? null;
}

/**
 * Atomically consume an invite: stamps consumed_at only when the invite is
 * unused and unexpired and returns the matched row. The conditional UPDATE
 * means two concurrent accepts can never both succeed.
 */
export async function consumeAdminInvite(rawToken: string, now = new Date()): Promise<AdminInviteRow | null> {
  const trimmed = rawToken.trim();
  if (!/^[0-9a-f]{64}$/i.test(trimmed)) return null;
  const rows = await db
    .update(adminInvitesTable)
    .set({ consumedAt: now })
    .where(and(
      eq(adminInvitesTable.tokenHash, sha256Hex(trimmed.toLowerCase())),
      isNull(adminInvitesTable.consumedAt),
      gt(adminInvitesTable.expiresAt, now),
    ))
    .returning({
      id: adminInvitesTable.id,
      companyId: adminInvitesTable.companyId,
      email: adminInvitesTable.email,
      name: adminInvitesTable.name,
    });
  return rows[0] ?? null;
}

/**
 * Cancel a pending invite: stamps consumed_at so the emailed link stops
 * working immediately. Scoped to the calling admin's company; returns the
 * cancelled row or null when the invite doesn't exist, belongs to another
 * company, or was already accepted/cancelled.
 */
export async function cancelAdminInvite(opts: {
  inviteId: number;
  companyId: number;
  now?: Date;
}): Promise<AdminInviteRow | null> {
  const rows = await db
    .update(adminInvitesTable)
    .set({ consumedAt: opts.now ?? new Date() })
    .where(and(
      eq(adminInvitesTable.id, opts.inviteId),
      eq(adminInvitesTable.companyId, opts.companyId),
      isNull(adminInvitesTable.consumedAt),
    ))
    .returning({
      id: adminInvitesTable.id,
      companyId: adminInvitesTable.companyId,
      email: adminInvitesTable.email,
      name: adminInvitesTable.name,
    });
  return rows[0] ?? null;
}

/** Un-consume an invite (accept failed after the atomic claim, e.g. the email raced into use). */
export async function releaseAdminInvite(inviteId: number): Promise<void> {
  await db
    .update(adminInvitesTable)
    .set({ consumedAt: sql`NULL` })
    .where(eq(adminInvitesTable.id, inviteId));
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** Sends the invite email via Outlook (same sender as every other CRM email). Throws on failure so the caller can surface it. */
export async function sendAdminInviteEmail(opts: {
  to: string;
  inviteUrl: string;
  companyName: string;
  invitedByEmail?: string | null;
}): Promise<void> {
  const { sendOutlookEmail } = await import("./outlookClient");

  const inviter = opts.invitedByEmail ? ` by ${opts.invitedByEmail}` : "";
  const subject = `You're invited to join ${opts.companyName}`;
  const htmlBody = `
    <div style="font-family: Arial, Helvetica, sans-serif; color: #1a1a1a; line-height: 1.6; max-width: 560px; margin: 0 auto;">
      <p>Hi,</p>
      <p>You've been invited${escapeHtml(inviter)} to create an admin account for <strong>${escapeHtml(opts.companyName)}</strong>.</p>
      <p style="margin: 24px 0;">
        <a href="${escapeHtml(opts.inviteUrl)}" style="background: #5C1A0B; color: #ffffff; padding: 12px 20px; border-radius: 8px; text-decoration: none; font-weight: bold;">Set Up Your Account</a>
      </p>
      <p style="font-size: 13px; color: #555;">This link expires in 7 days and can only be used once. If the button doesn't work, copy and paste this URL:</p>
      <p style="font-size: 13px; word-break: break-all;"><a href="${escapeHtml(opts.inviteUrl)}">${escapeHtml(opts.inviteUrl)}</a></p>
      <p style="font-size: 13px; color: #555;">If you weren't expecting this invitation, you can safely ignore this email.</p>
    </div>
  `.trim();

  await sendOutlookEmail({
    to: opts.to,
    subject,
    html: htmlBody,
  });
}
