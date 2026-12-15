import { db, adminInvitesTable, passwordResetTokensTable } from "@workspace/db";
import { and, isNotNull, lt, or } from "drizzle-orm";

// Periodic tidy-up for the two token tables that otherwise grow forever:
// admin teammate invites (admin_invites) and forgot-password tokens
// (password_reset_tokens). Rows are deleted once they are safely dead —
// consumed/used, or expired — for more than the grace period. The grace
// window keeps recent history around for debugging ("did my invite ever
// exist?") while still bounding table growth.
//
// Deleting is safe: both flows only ever match rows by token hash with
// `consumed_at/used_at IS NULL AND expires_at > now`, so nothing can ever
// resurrect a row this sweep removes.

export const STALE_TOKEN_GRACE_MS = 30 * 24 * 60 * 60 * 1000; // ~30 days

export interface StaleAuthTokenSweepResult {
  invitesDeleted: number;
  resetTokensDeleted: number;
}

export async function sweepStaleAuthTokens(now = new Date()): Promise<StaleAuthTokenSweepResult> {
  const cutoff = new Date(now.getTime() - STALE_TOKEN_GRACE_MS);

  // Consumed more than the grace period ago, OR expired more than the
  // grace period ago (covers never-consumed rows). Pending, unexpired rows
  // never match: their consumed_at is NULL and expires_at is in the future.
  const deletedInvites = await db
    .delete(adminInvitesTable)
    .where(or(
      and(isNotNull(adminInvitesTable.consumedAt), lt(adminInvitesTable.consumedAt, cutoff)),
      lt(adminInvitesTable.expiresAt, cutoff),
    ))
    .returning({ id: adminInvitesTable.id });

  const deletedResets = await db
    .delete(passwordResetTokensTable)
    .where(or(
      and(isNotNull(passwordResetTokensTable.usedAt), lt(passwordResetTokensTable.usedAt, cutoff)),
      lt(passwordResetTokensTable.expiresAt, cutoff),
    ))
    .returning({ id: passwordResetTokensTable.id });

  return {
    invitesDeleted: deletedInvites.length,
    resetTokensDeleted: deletedResets.length,
  };
}
