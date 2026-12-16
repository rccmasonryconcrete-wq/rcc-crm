import { Router, type IRouter, type Request, type Response } from "express";
import { db, companiesTable, usersTable, workersTable } from "@workspace/db";
import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { hashPassword, verifyPassword } from "../lib/passwords";
import {
  lockedForSeconds,
  lockedResponse,
  recordLoginFailure,
  clearLoginFailures,
} from "../lib/loginRateLimit";
import { ObjectStorageService } from "../lib/objectStorage";
import { trialEndDate } from "../lib/billing";
import { tryDeleteLogoObject } from "../lib/companyLogo";
import {
  clearSession,
  getSessionId,
  getSession,
  updateSession,
  createSession,
  SESSION_COOKIE,
  SESSION_TTL,
  type SessionData,
} from "../lib/auth";

const router: IRouter = Router();

function setSessionCookie(res: Response, sid: string) {
  res.cookie(SESSION_COOKIE, sid, {
    httpOnly: true,
    secure: true,
    sameSite: "lax",
    path: "/",
    maxAge: SESSION_TTL,
  });
}

router.get("/auth/user", async (req: Request, res: Response) => {
  const sid = getSessionId(req);
  if (!sid) {
    res.json({ user: null });
    return;
  }

  const session = await getSession(sid);
  if (!session) {
    res.json({ user: null });
    return;
  }

  res.json({
    user: {
      id: "anonymous",
      pinVerified: session.pinVerified ?? false,
      verifiedPortal: session.verifiedPortal ?? null,
      companyId: session.companyId ?? null,
      companyName: session.companyName ?? null,
    },
  });
});

router.post("/auth/session", async (req: Request, res: Response) => {
  const existingSid = getSessionId(req);
  if (existingSid) {
    const existing = await getSession(existingSid);
    if (existing) {
      res.json({ success: true });
      return;
    }
  }

  const sessionData: SessionData = {
    user: { id: "anonymous", email: null, firstName: null, lastName: null, profileImageUrl: null },
  };
  const sid = await createSession(sessionData);
  setSessionCookie(res, sid);
  res.json({ success: true });
});

router.post("/auth/logout", async (req: Request, res: Response) => {
  const sid = getSessionId(req);
  await clearSession(res, sid);
  res.json({ success: true });
});

async function ensureSession(req: Request, res: Response): Promise<string> {
  let sid = getSessionId(req);
  if (sid && (await getSession(sid))) return sid;
  const sessionData: SessionData = {
    user: { id: "anonymous", email: null, firstName: null, lastName: null, profileImageUrl: null },
  };
  sid = await createSession(sessionData);
  setSessionCookie(res, sid);
  return sid;
}

async function markSessionAdmin(
  sid: string,
  company: { id: number; name: string },
  user: { id: string; email: string },
): Promise<void> {
  const sessionData = (await getSession(sid)) ?? {
    user: { id: "anonymous", email: null, firstName: null, lastName: null, profileImageUrl: null },
  };
  sessionData.pinVerified = true;
  sessionData.verifiedPortal = "admin";
  sessionData.companyId = company.id;
  sessionData.companyName = company.name;
  sessionData.adminUserId = user.id;
  sessionData.adminEmail = user.email;
  await updateSession(sid, sessionData);
}

const AdminLoginBody = z.object({
  email: z.string().trim().toLowerCase().email("Enter a valid email address"),
  password: z.string().min(1, "Password is required"),
});

// Per-user admin login (replaced the shared admin PIN / verify-pin route).
router.post("/auth/login", async (req: Request, res: Response) => {
  const parsed = AdminLoginBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message ?? "Invalid request" });
    return;
  }
  const { email, password } = parsed.data;

  const locked = await lockedForSeconds("admin-login", email);
  if (locked > 0) {
    res.status(429).json(lockedResponse(locked));
    return;
  }

  const [user] = await db
    .select({
      id: usersTable.id,
      email: usersTable.email,
      passwordHash: usersTable.passwordHash,
      companyId: usersTable.companyId,
    })
    .from(usersTable)
    .where(sql`lower(${usersTable.email}) = ${email}`)
    .limit(1);

  if (!user?.passwordHash || !user.companyId || !verifyPassword(password, user.passwordHash)) {
    await recordLoginFailure("admin-login", email);
    res.status(401).json({ error: "Invalid email or password" });
    return;
  }

  const [company] = await db
    .select({ id: companiesTable.id, name: companiesTable.name })
    .from(companiesTable)
    .where(eq(companiesTable.id, user.companyId))
    .limit(1);
  if (!company) {
    res.status(401).json({ error: "Invalid email or password" });
    return;
  }

  await clearLoginFailures("admin-login", email);
  const sid = await ensureSession(req, res);
  await markSessionAdmin(sid, company, { id: user.id, email: user.email ?? email });
  res.json({ success: true, companyName: company.name });
});

const RegisterAdminBody = z.object({
  companyId: z.coerce.number().int().positive("Select your company"),
  setupCode: z.string().min(1, "Setup code is required"),
  email: z.string().trim().toLowerCase().email("Enter a valid email address"),
  password: z.string().min(8, "Password must be at least 8 characters"),
  name: z.string().trim().max(120).optional(),
});

// One-time self-registration for existing admins migrating off the shared
// PIN: the old plaintext admin PIN lives on (hashed) as the company's setup
// code. Anyone who knew the PIN can mint their own personal account.
router.post("/auth/register-admin", async (req: Request, res: Response) => {
  const parsed = RegisterAdminBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message ?? "Invalid request" });
    return;
  }
  const { companyId, setupCode, email, password, name } = parsed.data;

  const lockKey = `company-${companyId}`;
  const locked = await lockedForSeconds("admin-setup", lockKey);
  if (locked > 0) {
    res.status(429).json(lockedResponse(locked));
    return;
  }

  const [company] = await db
    .select({
      id: companiesTable.id,
      name: companiesTable.name,
      adminSetupCodeHash: companiesTable.adminSetupCodeHash,
    })
    .from(companiesTable)
    .where(eq(companiesTable.id, companyId))
    .limit(1);

  if (!company) {
    res.status(404).json({ error: "Company not found" });
    return;
  }
  if (!company.adminSetupCodeHash) {
    res.status(400).json({ error: "Self-registration is closed for this company. Ask an existing admin to invite you from Settings." });
    return;
  }
  if (!verifyPassword(setupCode, company.adminSetupCodeHash)) {
    await recordLoginFailure("admin-setup", lockKey);
    res.status(401).json({ error: "Invalid setup code" });
    return;
  }

  const [existingUser] = await db
    .select({ id: usersTable.id })
    .from(usersTable)
    .where(sql`lower(${usersTable.email}) = ${email}`)
    .limit(1);
  if (existingUser) {
    res.status(409).json({ error: "An account with that email already exists. Sign in instead." });
    return;
  }

  // The setup code is one-time: atomically consume (clear) it as part of
  // registration. The conditional WHERE means concurrent registrations with
  // the same code cannot both succeed — the loser sees zero updated rows.
  const consumed = await db
    .update(companiesTable)
    .set({ adminSetupCodeHash: null })
    .where(
      and(
        eq(companiesTable.id, company.id),
        eq(companiesTable.adminSetupCodeHash, company.adminSetupCodeHash),
      ),
    )
    .returning({ id: companiesTable.id });
  if (consumed.length === 0) {
    res.status(409).json({ error: "This setup code has already been used. Ask an existing admin to invite you from Settings." });
    return;
  }

  await clearLoginFailures("admin-setup", lockKey);

  const [user] = await db
    .insert(usersTable)
    .values({
      email,
      passwordHash: hashPassword(password),
      companyId: company.id,
      firstName: name || null,
    })
    .returning({ id: usersTable.id, email: usersTable.email });

  const sid = await ensureSession(req, res);
  await markSessionAdmin(sid, { id: company.id, name: company.name }, { id: user.id, email: user.email ?? email });
  res.json({ success: true, companyName: company.name });
});

// ---------------------------------------------------------------------------
// Self-service "forgot password" flow (admins + workers).
//
// POST /auth/forgot-password  { email, portal: "admin" | "worker" }
//   Always answers the same generic success — the endpoint must not be an
//   account-existence oracle. When the account exists (and, for workers, is
//   active), it mints a single-use 1-hour token and emails a reset link via
//   Outlook. Requests are rate-limited per email like login attempts.
//
// POST /auth/reset-password   { token, newPassword }
//   Redeems the token atomically (single-use), stores the new scrypt hash on
//   the right table, and kills any other outstanding tokens for the account.
// ---------------------------------------------------------------------------

const ForgotPasswordBody = z.object({
  email: z.string().trim().toLowerCase().email("Enter a valid email address"),
  portal: z.enum(["admin", "worker"]),
});

const FORGOT_GENERIC = {
  success: true,
  message: "If an account exists for that email, a reset link has been sent.",
};

router.post("/auth/forgot-password", async (req: Request, res: Response) => {
  const parsed = ForgotPasswordBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message ?? "Invalid request" });
    return;
  }
  const { email, portal } = parsed.data;

  // Throttle reset requests like failed logins: every request counts as a
  // "failure" for the email, so an attacker can't spam someone's inbox or
  // enumerate accounts by timing; 5 requests / 15 min then a lockout.
  const scope = "password-reset";
  const locked = await lockedForSeconds(scope, email);
  if (locked > 0) {
    res.status(429).json(lockedResponse(locked));
    return;
  }
  await recordLoginFailure(scope, email);

  try {
    let account: { type: "admin" | "worker"; id: string; email: string } | null = null;
    if (portal === "admin") {
      const [user] = await db
        .select({ id: usersTable.id, email: usersTable.email, passwordHash: usersTable.passwordHash })
        .from(usersTable)
        .where(sql`lower(${usersTable.email}) = ${email}`)
        .limit(1);
      if (user?.passwordHash) account = { type: "admin", id: user.id, email: user.email ?? email };
    } else {
      const workers = await db
        .select({
          id: workersTable.id,
          email: workersTable.email,
          status: workersTable.status,
          passwordHash: workersTable.passwordHash,
        })
        .from(workersTable)
        .where(sql`lower(${workersTable.email}) = ${email}`);
      // Workers without a password haven't finished first-login setup; they
      // need their employer-issued setup code, not a reset link.
      const active = workers.find((w) => w.status === "active" && w.passwordHash);
      if (active) account = { type: "worker", id: String(active.id), email: active.email };
    }

    if (account) {
      const { createPasswordResetToken, sendPasswordResetEmail } = await import("../lib/passwordReset");
      const token = await createPasswordResetToken({
        accountType: account.type,
        accountId: account.id,
        email: account.email,
      });
      // NOTE: must be the trusted resolver — reset links carry a live
      // credential, so the origin can never come from attacker-controllable
      // Host / X-Forwarded-Host headers.
      const { getTrustedPublicBaseUrl } = await import("../lib/publicBaseUrl");
      const resetUrl = `${getTrustedPublicBaseUrl(req)}/reset-password/${token}?portal=${account.type}`;
      try {
        await sendPasswordResetEmail({ to: account.email, resetUrl, accountType: account.type });
      } catch (err) {
        // Log but still answer generically — a mail failure must not become
        // an account oracle or a 500 on the public form.
        console.error("[PasswordReset] Failed to send reset email:", err);
      }
    }
  } catch (err) {
    console.error("[PasswordReset] forgot-password failed:", err);
  }

  res.json(FORGOT_GENERIC);
});

const ResetPasswordBody = z.object({
  token: z.string().trim().min(1, "Reset token is required"),
  newPassword: z.string().min(8, "Password must be at least 8 characters"),
});

const RESET_INVALID_MESSAGE =
  "This reset link is invalid, expired, or already used. Request a new one from the sign-in page.";

router.post("/auth/reset-password", async (req: Request, res: Response) => {
  const parsed = ResetPasswordBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message ?? "Invalid request" });
    return;
  }
  const { token, newPassword } = parsed.data;

  // Rate-limit redemption attempts per token so the endpoint can't be used
  // to brute-force token values (256-bit tokens make that hopeless anyway,
  // but the task calls for login-style limiting).
  const scope = "password-reset-confirm";
  const limiterKey = token.slice(0, 32);
  const locked = await lockedForSeconds(scope, limiterKey);
  if (locked > 0) {
    res.status(429).json(lockedResponse(locked));
    return;
  }

  const { consumePasswordResetToken, invalidateOutstandingResetTokens } = await import("../lib/passwordReset");
  const row = await consumePasswordResetToken(token);
  if (!row) {
    await recordLoginFailure(scope, limiterKey);
    res.status(400).json({ error: RESET_INVALID_MESSAGE });
    return;
  }

  const newHash = hashPassword(newPassword);
  let updatedRows: Array<{ id: unknown }>;
  if (row.accountType === "admin") {
    updatedRows = await db
      .update(usersTable)
      .set({ passwordHash: newHash, updatedAt: new Date() })
      .where(eq(usersTable.id, row.accountId))
      .returning({ id: usersTable.id });
  } else {
    const workerId = Number(row.accountId);
    updatedRows = Number.isFinite(workerId)
      ? await db
          .update(workersTable)
          .set({ passwordHash: newHash, updatedAt: new Date() })
          .where(eq(workersTable.id, workerId))
          .returning({ id: workersTable.id })
      : [];
  }
  if (updatedRows.length === 0) {
    // Account vanished between token mint and redemption.
    res.status(400).json({ error: RESET_INVALID_MESSAGE });
    return;
  }

  // Kill any other outstanding reset links and clear login lockouts so the
  // user can sign in immediately with the new password.
  await invalidateOutstandingResetTokens(row.accountType, row.accountId);
  await clearLoginFailures(row.accountType === "admin" ? "admin-login" : "worker-login", row.email);
  await clearLoginFailures(scope, limiterKey);

  res.json({ success: true, portal: row.accountType });
});

// ---------------------------------------------------------------------------
// Signed-in password change (no email round-trip).
//
// POST /auth/change-password  { currentPassword, newPassword }
//   Requires an authenticated admin session. Verifies the current password
//   before storing the new scrypt hash. Wrong-current-password attempts are
//   rate-limited like login so a hijacked session can't brute-force the
//   password out of the account.
// ---------------------------------------------------------------------------

const ChangePasswordBody = z.object({
  currentPassword: z.string().min(1, "Current password is required"),
  newPassword: z.string().min(8, "Password must be at least 8 characters"),
});

router.post("/auth/change-password", async (req: Request, res: Response) => {
  const sid = getSessionId(req);
  const session = sid ? await getSession(sid) : null;
  if (!session?.pinVerified || session.verifiedPortal !== "admin") {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }

  const parsed = ChangePasswordBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message ?? "Invalid request" });
    return;
  }
  const { currentPassword, newPassword } = parsed.data;

  // Prefer the stable user id from the session; older sessions from before
  // per-user auth may only carry the email.
  const scope = "admin-change-password";
  const limiterKey = session.adminUserId ?? session.adminEmail ?? sid!;
  const locked = await lockedForSeconds(scope, limiterKey);
  if (locked > 0) {
    res.status(429).json(lockedResponse(locked));
    return;
  }

  const [user] = session.adminUserId
    ? await db
        .select({ id: usersTable.id, passwordHash: usersTable.passwordHash })
        .from(usersTable)
        .where(eq(usersTable.id, session.adminUserId))
        .limit(1)
    : session.adminEmail
      ? await db
          .select({ id: usersTable.id, passwordHash: usersTable.passwordHash })
          .from(usersTable)
          .where(sql`lower(${usersTable.email}) = ${session.adminEmail.toLowerCase()}`)
          .limit(1)
      : [];
  if (!user?.passwordHash) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }

  if (!verifyPassword(currentPassword, user.passwordHash)) {
    await recordLoginFailure(scope, limiterKey);
    res.status(401).json({ error: "Current password is incorrect" });
    return;
  }

  await db
    .update(usersTable)
    .set({ passwordHash: hashPassword(newPassword), updatedAt: new Date() })
    .where(eq(usersTable.id, user.id));

  await clearLoginFailures(scope, limiterKey);
  if (session.adminEmail) await clearLoginFailures("admin-login", session.adminEmail);
  res.json({ success: true });
});

// ---------------------------------------------------------------------------
// Admin teammate invites.
//
// Once the one-time setup code is consumed, this is the only way to grant a
// new personal admin login. A signed-in admin mints a single-use, expiring,
// hashed invite token (mirroring the forgot-password pattern) and the invitee
// opens the emailed link to set a password and land signed in.
// ---------------------------------------------------------------------------

const CreateInviteBody = z.object({
  email: z.string().trim().toLowerCase().email("Enter a valid email address"),
  name: z.string().trim().max(120).optional(),
});

const INVITE_INVALID_MESSAGE =
  "This invite link is invalid, expired, or already used. Ask an admin to send a new one from Settings.";

async function requireAdminWithEmail(
  req: Request,
  res: Response,
): Promise<{ companyId: number; adminEmail: string | null } | null> {
  const sid = getSessionId(req);
  if (!sid) { res.status(401).json({ error: "Unauthorized" }); return null; }
  const session = await getSession(sid);
  if (!session?.pinVerified || session.verifiedPortal !== "admin" || !session.companyId) {
    res.status(403).json({ error: "Admin access required" });
    return null;
  }
  return { companyId: session.companyId, adminEmail: session.adminEmail ?? null };
}

// Create an invite and email the link.
router.post("/auth/invites", async (req: Request, res: Response) => {
  const ctx = await requireAdminWithEmail(req, res);
  if (!ctx) return;

  const parsed = CreateInviteBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message ?? "Invalid request" });
    return;
  }
  const { email, name } = parsed.data;

  const [existingUser] = await db
    .select({ id: usersTable.id })
    .from(usersTable)
    .where(sql`lower(${usersTable.email}) = ${email}`)
    .limit(1);
  if (existingUser) {
    res.status(409).json({ error: "An account with that email already exists. They can sign in directly." });
    return;
  }

  const [company] = await db
    .select({ id: companiesTable.id, name: companiesTable.name })
    .from(companiesTable)
    .where(eq(companiesTable.id, ctx.companyId))
    .limit(1);
  if (!company) { res.status(404).json({ error: "Company not found" }); return; }

  const { createAdminInvite, sendAdminInviteEmail } = await import("../lib/adminInvites");
  const rawToken = await createAdminInvite({
    companyId: ctx.companyId,
    email,
    name,
    invitedByEmail: ctx.adminEmail,
  });
  // Trusted resolver only — the link carries a live credential, so the
  // origin must never come from attacker-controllable Host headers.
  const { getTrustedPublicBaseUrl } = await import("../lib/publicBaseUrl");
  const inviteUrl = `${getTrustedPublicBaseUrl(req)}/accept-invite/${rawToken}`;
  try {
    await sendAdminInviteEmail({
      to: email,
      inviteUrl,
      companyName: company.name,
      invitedByEmail: ctx.adminEmail,
    });
  } catch (err) {
    console.error("[AdminInvite] Failed to send invite email:", err);
    res.status(502).json({ error: "The invite was created but the email could not be sent. Use the resend option to try again." });
    return;
  }
  res.json({ success: true });
});

// List this company's pending (not yet accepted) invites.
router.get("/auth/invites", async (req: Request, res: Response) => {
  const ctx = await requireAdminWithEmail(req, res);
  if (!ctx) return;
  const { adminInvitesTable } = await import("@workspace/db");
  const { isNull, desc } = await import("drizzle-orm");
  const rows = await db
    .select({
      id: adminInvitesTable.id,
      email: adminInvitesTable.email,
      name: adminInvitesTable.name,
      invitedByEmail: adminInvitesTable.invitedByEmail,
      expiresAt: adminInvitesTable.expiresAt,
      createdAt: adminInvitesTable.createdAt,
    })
    .from(adminInvitesTable)
    .where(and(eq(adminInvitesTable.companyId, ctx.companyId), isNull(adminInvitesTable.consumedAt)))
    .orderBy(desc(adminInvitesTable.createdAt));
  const now = Date.now();
  res.json(rows.map((r) => ({ ...r, expired: r.expiresAt ? r.expiresAt.getTime() <= now : false })));
});

// Resend: re-mint the token on a pending invite (fresh 7-day window) and email it again.
router.post("/auth/invites/:id/resend", async (req: Request, res: Response) => {
  const ctx = await requireAdminWithEmail(req, res);
  if (!ctx) return;
  const inviteId = Number(req.params.id);
  if (!Number.isInteger(inviteId) || inviteId <= 0) {
    res.status(400).json({ error: "Invalid invite id" });
    return;
  }

  const [company] = await db
    .select({ id: companiesTable.id, name: companiesTable.name })
    .from(companiesTable)
    .where(eq(companiesTable.id, ctx.companyId))
    .limit(1);
  if (!company) { res.status(404).json({ error: "Company not found" }); return; }

  const { remintAdminInvite, sendAdminInviteEmail } = await import("../lib/adminInvites");
  const reminted = await remintAdminInvite({ inviteId, companyId: ctx.companyId });
  if (!reminted) {
    res.status(404).json({ error: "Invite not found or already accepted." });
    return;
  }
  const { getTrustedPublicBaseUrl } = await import("../lib/publicBaseUrl");
  const inviteUrl = `${getTrustedPublicBaseUrl(req)}/accept-invite/${reminted.raw}`;
  try {
    await sendAdminInviteEmail({
      to: reminted.row.email,
      inviteUrl,
      companyName: company.name,
      invitedByEmail: ctx.adminEmail,
    });
  } catch (err) {
    console.error("[AdminInvite] Failed to resend invite email:", err);
    res.status(502).json({ error: "Could not send the invite email. Try again." });
    return;
  }
  res.json({ success: true });
});

// Cancel/revoke a pending invite: stamps consumed_at so the emailed link
// stops working immediately. Scoped to the admin's company.
router.delete("/auth/invites/:id", async (req: Request, res: Response) => {
  const ctx = await requireAdminWithEmail(req, res);
  if (!ctx) return;
  const inviteId = Number(req.params.id);
  if (!Number.isInteger(inviteId) || inviteId <= 0) {
    res.status(400).json({ error: "Invalid invite id" });
    return;
  }

  const { cancelAdminInvite } = await import("../lib/adminInvites");
  const cancelled = await cancelAdminInvite({ inviteId, companyId: ctx.companyId });
  if (!cancelled) {
    res.status(404).json({ error: "Invite not found or already accepted." });
    return;
  }
  res.json({ success: true, email: cancelled.email });
});

// Public peek: lets the accept page show who the invite is for (or a clear
// expired/used error) before the invitee types anything.
router.get("/auth/invites/lookup/:token", async (req: Request, res: Response) => {
  const { peekAdminInvite } = await import("../lib/adminInvites");
  const invite = await peekAdminInvite(String(req.params.token ?? ""));
  if (!invite) {
    res.status(400).json({ error: INVITE_INVALID_MESSAGE });
    return;
  }
  const [company] = await db
    .select({ name: companiesTable.name })
    .from(companiesTable)
    .where(eq(companiesTable.id, invite.companyId))
    .limit(1);
  res.json({ email: invite.email, name: invite.name, companyName: company?.name ?? null });
});

const AcceptInviteBody = z.object({
  token: z.string().trim().min(1, "Invite token is required"),
  password: z.string().min(8, "Password must be at least 8 characters"),
  name: z.string().trim().max(120).optional(),
});

// Public accept: validates the token, creates the user, consumes the invite
// atomically (single-use even under concurrent accepts), and signs them in.
router.post("/auth/accept-invite", async (req: Request, res: Response) => {
  const parsed = AcceptInviteBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message ?? "Invalid request" });
    return;
  }
  const { token, password, name } = parsed.data;

  // Rate-limit redemption attempts per token like reset-password.
  const scope = "admin-invite-accept";
  const limiterKey = token.slice(0, 32);
  const locked = await lockedForSeconds(scope, limiterKey);
  if (locked > 0) {
    res.status(429).json(lockedResponse(locked));
    return;
  }

  const { consumeAdminInvite, releaseAdminInvite } = await import("../lib/adminInvites");
  const invite = await consumeAdminInvite(token);
  if (!invite) {
    await recordLoginFailure(scope, limiterKey);
    res.status(400).json({ error: INVITE_INVALID_MESSAGE });
    return;
  }

  const [existingUser] = await db
    .select({ id: usersTable.id })
    .from(usersTable)
    .where(sql`lower(${usersTable.email}) = ${invite.email}`)
    .limit(1);
  if (existingUser) {
    // The email raced into use since the invite was sent. Keep the invite
    // consumed? No — nothing was granted; leave it usable is pointless since
    // the account exists. Keep consumed and answer clearly.
    res.status(409).json({ error: "An account with that email already exists. Sign in instead." });
    return;
  }

  const [company] = await db
    .select({ id: companiesTable.id, name: companiesTable.name })
    .from(companiesTable)
    .where(eq(companiesTable.id, invite.companyId))
    .limit(1);
  if (!company) {
    // Company vanished between invite mint and accept; release so the state
    // isn't silently half-consumed.
    await releaseAdminInvite(invite.id);
    res.status(400).json({ error: INVITE_INVALID_MESSAGE });
    return;
  }

  const [user] = await db
    .insert(usersTable)
    .values({
      email: invite.email,
      passwordHash: hashPassword(password),
      companyId: invite.companyId,
      firstName: name?.trim() || invite.name || null,
    })
    .returning({ id: usersTable.id, email: usersTable.email });

  await clearLoginFailures(scope, limiterKey);
  const sid = await ensureSession(req, res);
  await markSessionAdmin(sid, { id: company.id, name: company.name }, { id: user.id, email: user.email ?? invite.email });
  res.json({ success: true, companyName: company.name, email: invite.email });
});

async function requireAdmin(req: Request, res: Response): Promise<{ companyId: number } | null> {
  const sid = getSessionId(req);
  if (!sid) { res.status(401).json({ error: "Unauthorized" }); return null; }
  const session = await getSession(sid);
  if (!session?.pinVerified || session.verifiedPortal !== "admin" || !session.companyId) {
    res.status(403).json({ error: "Admin access required" });
    return null;
  }
  return { companyId: session.companyId };
}

// Only accept object paths in the canonical `/objects/uploads/<uuid>` shape
// emitted by ObjectStorageService.normalizeObjectEntityPath. This blocks an
// admin from PATCHing arbitrary strings (e.g. paths pointing at other private
// areas) into the insurance-doc columns.
const objectPathRegex = /^\/objects\/uploads\/[0-9a-fA-F-]{8,}$/;
const insurancePathSchema = z.string().trim().regex(objectPathRegex, "Invalid object path").nullable().optional()
  .or(z.literal("").transform(() => null));

const updateCompanyEmailIdentitySchema = z.object({
  email: z.string().trim().email("Invalid email address").nullable().optional()
    .or(z.literal("").transform(() => null)),
  emailDisplayName: z.string().trim().max(120, "Display name must be 120 characters or fewer").nullable().optional()
    .or(z.literal("").transform(() => null)),
  phone: z.string().trim().max(80, "Phone must be 80 characters or fewer").nullable().optional()
    .or(z.literal("").transform(() => null)),
  website: z.string().trim().max(255, "Website must be 255 characters or fewer").nullable().optional()
    .or(z.literal("").transform(() => null)),
  generalLiabilityDocPath: insurancePathSchema,
  generalLiabilityDocName: z.string().trim().max(255).nullable().optional()
    .or(z.literal("").transform(() => null)),
  workersCompDocPath: insurancePathSchema,
  workersCompDocName: z.string().trim().max(255).nullable().optional()
    .or(z.literal("").transform(() => null)),
  googleReviewLink: z.string().trim()
    .url("Review link must be a valid URL")
    .max(500, "Review link must be 500 characters or fewer")
    .refine((v) => /^https?:\/\//i.test(v), "Review link must start with http:// or https://")
    .nullable().optional()
    .or(z.literal("").transform(() => null)),
  autoJobReminderEnabled: z.boolean().optional(),
  paymentReminderEmailEnabled: z.boolean().optional(),
  autoJobReminderLeadDays: z.number().int("Lead days must be a whole number")
    .min(1, "Lead days must be at least 1")
    .max(30, "Lead days must be 30 or fewer")
    .optional(),
  awaitingQuoteDays: z.number().int("Awaiting-quote days must be a whole number")
    .min(1, "Awaiting-quote days must be at least 1")
    .max(60, "Awaiting-quote days must be 60 or fewer")
    .optional(),
  overdueInvoiceDays: z.number().int("Overdue-invoice days must be a whole number")
    .min(1, "Overdue-invoice days must be at least 1")
    .max(180, "Overdue-invoice days must be 180 or fewer")
    .optional(),
  subPayoutPercent: z.number().int("Sub payout percent must be a whole number")
    .min(0, "Sub payout percent must be 0 or more")
    .max(100, "Sub payout percent must be 100 or less")
    .optional(),
});

const currentCompanyColumns = {
  id: companiesTable.id,
  name: companiesTable.name,
  email: companiesTable.email,
  emailDisplayName: companiesTable.emailDisplayName,
  phone: companiesTable.phone,
  website: companiesTable.website,
  logoUrl: companiesTable.logoUrl,
  generalLiabilityDocPath: companiesTable.generalLiabilityDocPath,
  generalLiabilityDocName: companiesTable.generalLiabilityDocName,
  workersCompDocPath: companiesTable.workersCompDocPath,
  workersCompDocName: companiesTable.workersCompDocName,
  googleReviewLink: companiesTable.googleReviewLink,
  autoJobReminderEnabled: companiesTable.autoJobReminderEnabled,
  autoJobReminderLeadDays: companiesTable.autoJobReminderLeadDays,
  paymentReminderEmailEnabled: companiesTable.paymentReminderEmailEnabled,
  awaitingQuoteDays: companiesTable.awaitingQuoteDays,
  overdueInvoiceDays: companiesTable.overdueInvoiceDays,
  subPayoutPercent: companiesTable.subPayoutPercent,
} as const;

async function getCurrentCompanyEmailHandler(req: Request, res: Response) {
  const ctx = await requireAdmin(req, res);
  if (!ctx) return;
  const [company] = await db
    .select(currentCompanyColumns)
    .from(companiesTable)
    .where(eq(companiesTable.id, ctx.companyId));
  if (!company) { res.status(404).json({ error: "Company not found" }); return; }
  res.json(company);
}

async function updateCurrentCompanyEmailHandler(req: Request, res: Response) {
  const ctx = await requireAdmin(req, res);
  if (!ctx) return;

  const parsed = updateCompanyEmailIdentitySchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message ?? "Invalid request" });
    return;
  }
  const body = parsed.data;
  const updates: Record<string, string | number | boolean | null | Date> = { updatedAt: new Date() };
  if (body.email !== undefined) updates.email = body.email;
  if (body.emailDisplayName !== undefined) updates.emailDisplayName = body.emailDisplayName;
  if (body.phone !== undefined) updates.phone = body.phone;
  if (body.website !== undefined) updates.website = body.website;
  if (body.generalLiabilityDocPath !== undefined) updates.generalLiabilityDocPath = body.generalLiabilityDocPath;
  if (body.generalLiabilityDocName !== undefined) updates.generalLiabilityDocName = body.generalLiabilityDocName;
  if (body.workersCompDocPath !== undefined) updates.workersCompDocPath = body.workersCompDocPath;
  if (body.workersCompDocName !== undefined) updates.workersCompDocName = body.workersCompDocName;
  if (body.googleReviewLink !== undefined) updates.googleReviewLink = body.googleReviewLink;
  if (body.autoJobReminderEnabled !== undefined) updates.autoJobReminderEnabled = body.autoJobReminderEnabled;
  if (body.paymentReminderEmailEnabled !== undefined) updates.paymentReminderEmailEnabled = body.paymentReminderEmailEnabled;
  if (body.autoJobReminderLeadDays !== undefined) updates.autoJobReminderLeadDays = body.autoJobReminderLeadDays;
  if (body.awaitingQuoteDays !== undefined) updates.awaitingQuoteDays = body.awaitingQuoteDays;
  if (body.overdueInvoiceDays !== undefined) updates.overdueInvoiceDays = body.overdueInvoiceDays;
  if (body.subPayoutPercent !== undefined) updates.subPayoutPercent = body.subPayoutPercent;

  const [company] = await db
    .update(companiesTable)
    .set(updates)
    .where(eq(companiesTable.id, ctx.companyId))
    .returning(currentCompanyColumns);

  // Invalidate cached identity so subsequent emails pick up the change.
  const { invalidateCompanyEmailIdentity } = await import("../lib/companyEmail");
  invalidateCompanyEmailIdentity(ctx.companyId);

  res.json(company);
}

async function downloadCurrentCompanyInsuranceDocHandler(req: Request, res: Response) {
  const ctx = await requireAdmin(req, res);
  if (!ctx) return;
  const docType = req.params.type;
  if (docType !== "general-liability" && docType !== "workers-comp") {
    res.status(400).json({ error: "Invalid document type" });
    return;
  }
  const [company] = await db
    .select(currentCompanyColumns)
    .from(companiesTable)
    .where(eq(companiesTable.id, ctx.companyId));
  if (!company) { res.status(404).json({ error: "Company not found" }); return; }

  const objectPath = docType === "general-liability"
    ? company.generalLiabilityDocPath
    : company.workersCompDocPath;
  const fileName = docType === "general-liability"
    ? company.generalLiabilityDocName
    : company.workersCompDocName;
  if (!objectPath) {
    res.status(404).json({ error: "Document not on file" });
    return;
  }

  // `?download=1` (or `download=true`) forces a save-as response so admins
  // can hand a copy to a client/GC without right-click → save. Mirrors the
  // worker-portal route's behavior.
  const downloadParam = typeof req.query.download === "string" ? req.query.download.toLowerCase() : "";
  const forceDownload = downloadParam === "1" || downloadParam === "true";

  const { streamCompanyInsuranceDoc } = await import("../lib/insuranceDocStream");
  await streamCompanyInsuranceDoc(res, { objectPath, fileName, forceDownload });
}

const LOGO_ALLOWED_MIME_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/jpg",
  "image/svg+xml",
  "image/webp",
]);
const MAX_LOGO_BYTES = 5 * 1024 * 1024; // 5 MB

const logoStorage = new ObjectStorageService();

// White-label: branding identity for the logged-in company (display name +
// contact lines, with legacy RCC fallbacks applied server-side), used by
// in-app client-facing renders such as the view-quote document header.
async function getCurrentCompanyIdentityHandler(req: Request, res: Response) {
  const ctx = await requireAdmin(req, res);
  if (!ctx) return;
  const { getCompanyIdentity } = await import("../lib/companyIdentity");
  const identity = await getCompanyIdentity(ctx.companyId);
  res.json({
    name: identity.name,
    shortName: identity.shortName,
    phone: identity.phone,
    email: identity.email,
    website: identity.website,
    address: identity.address,
    isRcc: identity.isRcc,
  });
}
router.get("/companies/current/identity", getCurrentCompanyIdentityHandler);

router.get("/auth/companies/current", getCurrentCompanyEmailHandler);
router.patch("/auth/companies/current", updateCurrentCompanyEmailHandler);
router.get("/companies/current", getCurrentCompanyEmailHandler);
router.patch("/companies/current", updateCurrentCompanyEmailHandler);
router.get("/companies/current/insurance-document/:type", downloadCurrentCompanyInsuranceDocHandler);

router.post("/auth/companies/current/logo", async (req: Request, res: Response) => {
  const ctx = await requireAdmin(req, res);
  if (!ctx) return;

  const body = req.body as { objectPath?: unknown; contentType?: unknown; size?: unknown };
  if (typeof body.objectPath !== "string" || !body.objectPath.startsWith("/objects/")) {
    res.status(400).json({ error: "objectPath is required" });
    return;
  }
  if (typeof body.contentType !== "string" || !LOGO_ALLOWED_MIME_TYPES.has(body.contentType)) {
    res.status(415).json({ error: "Unsupported logo format. Use PNG, JPG, SVG, or WEBP." });
    return;
  }
  if (typeof body.size === "number" && body.size > MAX_LOGO_BYTES) {
    res.status(413).json({ error: "Logo too large (max 5 MB)" });
    return;
  }

  // Verify the uploaded object exists.
  try {
    await logoStorage.getObjectEntityFile(body.objectPath);
  } catch {
    res.status(400).json({ error: "Uploaded file not found" });
    return;
  }

  // Best-effort delete the previous logo before swapping.
  const [prev] = await db
    .select({ logoUrl: companiesTable.logoUrl })
    .from(companiesTable)
    .where(eq(companiesTable.id, ctx.companyId));

  const [company] = await db
    .update(companiesTable)
    .set({ logoUrl: body.objectPath, updatedAt: new Date() })
    .where(eq(companiesTable.id, ctx.companyId))
    .returning(currentCompanyColumns);

  if (prev?.logoUrl && prev.logoUrl !== body.objectPath) {
    await tryDeleteLogoObject(prev.logoUrl);
  }

  res.json(company);
});

router.delete("/auth/companies/current/logo", async (req: Request, res: Response) => {
  const ctx = await requireAdmin(req, res);
  if (!ctx) return;

  const [prev] = await db
    .select({ logoUrl: companiesTable.logoUrl })
    .from(companiesTable)
    .where(eq(companiesTable.id, ctx.companyId));

  const [company] = await db
    .update(companiesTable)
    .set({ logoUrl: null, updatedAt: new Date() })
    .where(eq(companiesTable.id, ctx.companyId))
    .returning(currentCompanyColumns);

  if (prev?.logoUrl) {
    await tryDeleteLogoObject(prev.logoUrl);
  }

  res.json(company);
});

router.get("/auth/companies", async (_req: Request, res: Response) => {
  const companies = await db
    .select({ id: companiesTable.id, name: companiesTable.name })
    .from(companiesTable);
  res.json(companies);
});

const CreateCompanyBody = z.object({
  name: z.string().trim().min(1, "Company name is required"),
  adminEmail: z.string().trim().toLowerCase().email("Enter a valid admin email address"),
  adminPassword: z.string().min(8, "Admin password must be at least 8 characters"),
  adminName: z.string().trim().max(120).optional(),
});

// Creates a company together with its first personal admin account.
//
// Who may create a company: a signed-in office admin (Settings → companies),
// or anyone during first-time setup when the CRM has no companies yet.
// Otherwise strangers could sign up on the public login page. Set
// ALLOW_PUBLIC_COMPANY_SIGNUP=true to reopen public sign-up (e.g. if the CRM
// is ever offered to other contractors).
router.post("/auth/companies", async (req: Request, res: Response) => {
  const isOfficeAdmin = !!req.user && !req.user.isWorkerToken;
  const publicSignupAllowed = process.env.ALLOW_PUBLIC_COMPANY_SIGNUP === "true";
  if (!isOfficeAdmin && !publicSignupAllowed) {
    const [existingCompany] = await db.select({ id: companiesTable.id }).from(companiesTable).limit(1);
    if (existingCompany) {
      res.status(403).json({ error: "New companies can only be created by a signed-in admin." });
      return;
    }
  }
  const parsed = CreateCompanyBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message ?? "Invalid request" });
    return;
  }
  const { name, adminEmail, adminPassword, adminName } = parsed.data;

  const [existing] = await db
    .select({ id: usersTable.id })
    .from(usersTable)
    .where(sql`lower(${usersTable.email}) = ${adminEmail}`)
    .limit(1);
  if (existing) {
    res.status(409).json({ error: "An account with that email already exists. Sign in instead." });
    return;
  }

  // Company + first admin are saved together: if the connection drops part
  // way, neither is kept (no company that nobody can log into).
  const company = await db.transaction(async (tx) => {
    const [created] = await tx
      .insert(companiesTable)
      .values({ name, subscriptionStatus: "trialing", trialEndsAt: trialEndDate() })
      .returning();
    await tx.insert(usersTable).values({
      email: adminEmail,
      passwordHash: hashPassword(adminPassword),
      companyId: created.id,
      firstName: adminName || null,
    });
    return created;
  });

  res.json({ id: company.id, name: company.name });
});

export default router;
