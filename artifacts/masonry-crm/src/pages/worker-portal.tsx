import { useState, useEffect } from "react";
import { useLocation } from "wouter";
import { useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Lock, Mail } from "lucide-react";
import { useT, LanguageToggleHeader, translate } from "@/lib/i18n";
import { useAuthContext } from "@/components/auth-provider";

const BASE = import.meta.env.BASE_URL.replace(/\/$/, "");

async function apiFetch(path: string, options?: RequestInit) {
  const res = await fetch(`${BASE}/api${path}`, {
    headers: { "Content-Type": "application/json" },
    ...options,
  });
  const body = await res.json().catch(() => ({})) as Record<string, unknown>;
  if (!res.ok) throw new Error(typeof body.error === "string" ? body.error : translate("wp.requestFailed", { status: res.status }));
  return body;
}

export default function WorkerPortal() {
  const [, navigate] = useLocation();
  const qc = useQueryClient();
  const { setPortalChoice } = useAuthContext();
  const t = useT();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  // First-login password setup: shown when the API answers the login
  // attempt with 409 setupRequired (worker has no password yet).
  const [setupMode, setSetupMode] = useState(false);
  // Self-service "forgot password" flow: email → reset link via email.
  const [forgotMode, setForgotMode] = useState(false);
  const [forgotSent, setForgotSent] = useState(false);
  const [setupCode, setSetupCode] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");

  useEffect(() => {
    const stored = localStorage.getItem("workerToken");
    const storedRole = localStorage.getItem("workerRole");
    if (stored) {
      const isPMRole = storedRole === "project_manager" || storedRole === "foreman";
      // Mark this session as the employee portal so the AuthGate routes the
      // worker app instead of falling back to the portal chooser — someone
      // landing directly on /worker-portal never went through the chooser.
      setPortalChoice("employee");
      // PMs and foremen now share the admin portal at "/". Members keep
      // landing on the worker Jobs section.
      navigate(isPMRole ? "/" : "/worker-portal/jobs");
    }
  }, [navigate, setPortalChoice]);

  const finishLogin = (data: { token: string; name: string; workerId: number; role?: string }) => {
    // Wipe any cached data from a previous worker on this device — the
    // 5-minute staleTime would otherwise let a freshly-logged-in user
    // see the previous user's company-wide PM data on first paint.
    qc.clear();
    localStorage.setItem("workerToken", data.token);
    localStorage.setItem("workerName", data.name);
    localStorage.setItem("workerId", String(data.workerId));
    // Persist role so the next reload routes the user to the right home
    // (PM hub vs. regular worker dashboard) without an extra round-trip.
    if (data.role) localStorage.setItem("workerRole", data.role);
    const isPMRole = data.role === "project_manager" || data.role === "foreman";
    // Mark this session as the employee portal so the AuthGate routes the
    // worker app (or the PM admin view) instead of the portal chooser when
    // the login started directly on /worker-portal.
    setPortalChoice("employee");
    // PMs and foremen now share the admin portal at "/". Members keep
    // landing on the worker Jobs section.
    navigate(isPMRole ? "/" : "/worker-portal/jobs");
  };

  const handleLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    setError("");
    setLoading(true);
    try {
      const res = await fetch(`${BASE}/api/worker-portal/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email, password }),
      });
      const body = await res.json().catch(() => ({})) as Record<string, unknown>;
      if (res.status === 409 && body.setupRequired) {
        // No password yet — walk the worker through first-login setup.
        setSetupMode(true);
        return;
      }
      if (!res.ok) {
        throw new Error(typeof body.error === "string" ? body.error : translate("wp.requestFailed", { status: res.status }));
      }
      finishLogin(body as unknown as { token: string; name: string; workerId: number; role?: string });
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : t("login.failed"));
    } finally {
      setLoading(false);
    }
  };

  const handleForgot = async (e: React.FormEvent) => {
    e.preventDefault();
    setError("");
    setLoading(true);
    try {
      await apiFetch("/auth/forgot-password", {
        method: "POST",
        body: JSON.stringify({ email, portal: "worker" }),
      });
      setForgotSent(true);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : t("login.failed"));
    } finally {
      setLoading(false);
    }
  };

  const handleSetup = async (e: React.FormEvent) => {
    e.preventDefault();
    setError("");
    if (newPassword !== confirmPassword) {
      setError(t("login.passwordMismatch"));
      return;
    }
    setLoading(true);
    try {
      const data = await apiFetch("/worker-portal/setup-password", {
        method: "POST",
        body: JSON.stringify({ email, setupCode, newPassword }),
      }) as unknown as { token: string; name: string; workerId: number; role?: string };
      finishLogin(data);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : t("login.failed"));
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="min-h-screen bg-background flex items-center justify-center p-4">
      {/* Floating language toggle in the corner — the login screen has
          no other chrome to hang it off of, but Spanish-first crews
          still need a way to flip languages before they sign in. */}
      <div className="absolute top-3 right-3">
        <LanguageToggleHeader />
      </div>
      <div className="w-full max-w-sm">
        <div className="text-center mb-8">
          <div className="flex justify-center mb-4">
            <img
              src={`${import.meta.env.BASE_URL.replace(/\/$/, "")}/api/branding/logo`}
              alt={t("common.logoAlt")}
              className="h-24 w-auto object-contain"
            />
          </div>
          <p className="text-muted-foreground mt-1 text-sm">{t("login.subtitle")}</p>
        </div>

        <div className="bg-card rounded-2xl border border-border/50 shadow-lg p-6">
          {forgotMode ? (
            <form onSubmit={handleForgot} className="space-y-4">
              <div className="space-y-1">
                <h2 className="text-base font-semibold">{t("reset.forgotTitle")}</h2>
                <p className="text-xs text-muted-foreground">{t("reset.forgotDesc")}</p>
              </div>
              <div className="space-y-2">
                <label className="text-sm font-medium text-foreground flex items-center gap-1.5">
                  <Mail className="h-3.5 w-3.5 text-muted-foreground" /> {t("common.email")}
                </label>
                <Input
                  type="email"
                  value={email}
                  onChange={e => setEmail(e.target.value)}
                  className="rounded-xl h-11 bg-background"
                  placeholder={t("login.emailPlaceholder")}
                  autoComplete="username"
                  disabled={loading || forgotSent}
                  required
                />
              </div>
              {forgotSent && (
                <div className="rounded-xl bg-green-500/10 border border-green-500/20 text-green-700 text-sm p-3">
                  {t("reset.sent")}
                </div>
              )}
              {error && (
                <div className="rounded-xl bg-destructive/10 border border-destructive/20 text-destructive text-sm p-3">
                  {error}
                </div>
              )}
              {!forgotSent && (
                <Button type="submit" disabled={loading || !email} className="w-full h-11 rounded-xl bg-primary text-white font-semibold">
                  {loading ? t("reset.sending") : t("reset.send")}
                </Button>
              )}
              <button
                type="button"
                onClick={() => { setForgotMode(false); setForgotSent(false); setError(""); }}
                className="block w-full text-center text-xs text-primary hover:underline"
              >
                {t("login.backToSignIn")}
              </button>
            </form>
          ) : !setupMode ? (
            <form onSubmit={handleLogin} className="space-y-4">
              <div className="space-y-2">
                <label className="text-sm font-medium text-foreground flex items-center gap-1.5">
                  <Mail className="h-3.5 w-3.5 text-muted-foreground" /> {t("common.email")}
                </label>
                <Input
                  type="email"
                  value={email}
                  onChange={e => setEmail(e.target.value)}
                  className="rounded-xl h-11 bg-background"
                  placeholder={t("login.emailPlaceholder")}
                  autoComplete="username"
                  required
                />
              </div>
              <div className="space-y-2">
                <label className="text-sm font-medium text-foreground flex items-center gap-1.5">
                  <Lock className="h-3.5 w-3.5 text-muted-foreground" /> {t("login.password")}
                </label>
                <Input
                  type="password"
                  value={password}
                  onChange={e => setPassword(e.target.value)}
                  className="rounded-xl h-11 bg-background"
                  placeholder="••••••••"
                  autoComplete="current-password"
                  required
                />
              </div>
              {error && (
                <div className="rounded-xl bg-destructive/10 border border-destructive/20 text-destructive text-sm p-3">
                  {error}
                </div>
              )}
              <Button type="submit" disabled={loading} className="w-full h-11 rounded-xl bg-primary text-white font-semibold">
                {loading ? t("common.signingIn") : t("common.signIn")}
              </Button>
              <button
                type="button"
                onClick={() => { setForgotMode(true); setError(""); }}
                className="block w-full text-center text-xs text-primary hover:underline"
              >
                {t("reset.forgotLink")}
              </button>
            </form>
          ) : (
            <form onSubmit={handleSetup} className="space-y-4">
              <div className="space-y-1">
                <h2 className="text-base font-semibold">{t("login.setupTitle")}</h2>
                <p className="text-xs text-muted-foreground">{t("login.setupDesc")}</p>
              </div>
              <div className="space-y-2">
                <label className="text-sm font-medium text-foreground flex items-center gap-1.5">
                  <Lock className="h-3.5 w-3.5 text-muted-foreground" /> {t("login.setupCode")}
                </label>
                <Input
                  type="password"
                  value={setupCode}
                  onChange={e => setSetupCode(e.target.value.toUpperCase())}
                  className="rounded-xl h-11 bg-background font-mono tracking-wider"
                  placeholder="XXXXX-XXXXX"
                  autoComplete="off"
                  required
                />
              </div>
              <div className="space-y-2">
                <label className="text-sm font-medium text-foreground flex items-center gap-1.5">
                  <Lock className="h-3.5 w-3.5 text-muted-foreground" /> {t("login.newPassword")}
                </label>
                <Input
                  type="password"
                  value={newPassword}
                  onChange={e => setNewPassword(e.target.value)}
                  className="rounded-xl h-11 bg-background"
                  placeholder={t("login.passwordMinHint")}
                  minLength={8}
                  autoComplete="new-password"
                  required
                />
              </div>
              <div className="space-y-2">
                <label className="text-sm font-medium text-foreground flex items-center gap-1.5">
                  <Lock className="h-3.5 w-3.5 text-muted-foreground" /> {t("login.confirmPassword")}
                </label>
                <Input
                  type="password"
                  value={confirmPassword}
                  onChange={e => setConfirmPassword(e.target.value)}
                  className="rounded-xl h-11 bg-background"
                  minLength={8}
                  autoComplete="new-password"
                  required
                />
              </div>
              {error && (
                <div className="rounded-xl bg-destructive/10 border border-destructive/20 text-destructive text-sm p-3">
                  {error}
                </div>
              )}
              <Button type="submit" disabled={loading} className="w-full h-11 rounded-xl bg-primary text-white font-semibold">
                {loading ? t("common.signingIn") : t("login.setupSubmit")}
              </Button>
              <button
                type="button"
                onClick={() => { setSetupMode(false); setError(""); }}
                className="block w-full text-center text-xs text-primary hover:underline"
              >
                {t("login.backToSignIn")}
              </button>
            </form>
          )}
        </div>
      </div>
    </div>
  );
}
