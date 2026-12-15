import { useEffect, useState } from "react";
import { useLocation } from "wouter";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Lock, Mail, KeyRound } from "lucide-react";
import { useAuthContext } from "@/components/auth-provider";
import { useT } from "@/lib/i18n";

const BASE = import.meta.env.BASE_URL.replace(/\/$/, "");

interface CompanyOption {
  id: number;
  name: string;
}

async function postJson(path: string, body: unknown): Promise<Record<string, unknown>> {
  const res = await fetch(`${BASE}/api${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    credentials: "include",
    body: JSON.stringify(body),
  });
  const raw = await res.text();
  let data: Record<string, unknown> = {};
  try {
    data = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
  } catch {
    throw new Error(res.status >= 500 ? "server" : "conn");
  }
  if (!res.ok) {
    throw new Error(typeof data.error === "string" ? data.error : "invalid");
  }
  return data;
}

// Admin sign-in. Personal email + password accounts replaced the old
// shared company PIN; the "first-time setup" mode lets an admin who only
// has the legacy PIN (now a one-time setup code) create their account.
export default function PinLogin() {
  const t = useT();
  const [mode, setMode] = useState<"login" | "setup" | "forgot">("login");
  const [forgotSent, setForgotSent] = useState(false);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [setupCode, setSetupCode] = useState("");
  const [companies, setCompanies] = useState<CompanyOption[]>([]);
  const [companyId, setCompanyId] = useState<string>("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const { setPortalChoice, refreshPinStatus } = useAuthContext();
  const [, setLocation] = useLocation();

  useEffect(() => {
    if (mode !== "setup" || companies.length > 0) return;
    fetch(`${BASE}/api/auth/companies`, { credentials: "include" })
      .then((r) => (r.ok ? r.json() : []))
      .then((rows: CompanyOption[]) => {
        setCompanies(rows);
        if (rows.length === 1) setCompanyId(String(rows[0].id));
      })
      .catch(() => {});
  }, [mode, companies.length]);

  const mapError = (err: unknown): string => {
    const msg = err instanceof Error ? err.message : "";
    if (msg === "server") return t("pin.serverError");
    if (msg === "conn") return t("pin.connError");
    if (msg === "invalid" || !msg) return t("alogin.invalid");
    // Bilingual mapping for the closed-registration paths: once the one-time
    // setup code is gone, an existing admin must send an invite from Settings.
    if (/self-registration is closed/i.test(msg)) return t("alogin.registrationClosed");
    if (/setup code has already been used/i.test(msg)) return t("alogin.setupCodeUsed");
    return msg;
  };

  const handleLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    setError("");
    setLoading(true);
    try {
      await postJson("/auth/login", { email, password });
      await refreshPinStatus();
      // The sign-in form usually lives at /login, which doesn't exist in
      // the authenticated router — land on the dashboard instead of a 404.
      setLocation("/", { replace: true });
    } catch (err: unknown) {
      setError(mapError(err));
    } finally {
      setLoading(false);
    }
  };

  const handleSetup = async (e: React.FormEvent) => {
    e.preventDefault();
    setError("");
    if (password !== confirm) {
      setError(t("alogin.passwordMismatch"));
      return;
    }
    setLoading(true);
    try {
      await postJson("/auth/register-admin", {
        companyId: Number(companyId),
        setupCode,
        email,
        password,
      });
      await refreshPinStatus();
      // Same as login: leave /login behind so the dashboard shows.
      setLocation("/", { replace: true });
    } catch (err: unknown) {
      setError(mapError(err));
    } finally {
      setLoading(false);
    }
  };

  const switchMode = (next: "login" | "setup" | "forgot") => {
    setMode(next);
    setError("");
    setPassword("");
    setConfirm("");
    setForgotSent(false);
  };

  const handleForgot = async (e: React.FormEvent) => {
    e.preventDefault();
    setError("");
    setLoading(true);
    try {
      await postJson("/auth/forgot-password", { email, portal: "admin" });
      setForgotSent(true);
    } catch (err: unknown) {
      setError(mapError(err));
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="flex h-screen items-center justify-center bg-background">
      <div className="text-center space-y-6 max-w-sm w-full mx-auto px-6">
        <div className="space-y-2">
          <div className="flex justify-center mb-4">
            <img
              src={`${import.meta.env.BASE_URL.replace(/\/$/, "")}/api/branding/logo`}
              alt={t("common.logoAlt")}
              className="h-24 w-auto object-contain"
            />
          </div>
          <p className="text-muted-foreground">
            {mode === "login" ? t("pin.adminAccess") : mode === "setup" ? t("alogin.setupTitle") : t("reset.forgotTitle")}
          </p>
        </div>

        {mode === "login" ? (
          <form onSubmit={handleLogin} className="space-y-4 text-left">
            <div className="space-y-2">
              <label htmlFor="admin-email" className="block text-sm font-medium text-foreground/70">
                {t("common.email")}
              </label>
              <div className="relative">
                <Mail className="absolute left-3 top-1/2 -translate-y-1/2 h-5 w-5 text-muted-foreground" />
                <Input
                  id="admin-email"
                  type="email"
                  placeholder={t("alogin.emailPlaceholder")}
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  disabled={loading}
                  className="pl-10"
                  autoComplete="username"
                  required
                />
              </div>
            </div>
            <div className="space-y-2">
              <label htmlFor="admin-password" className="block text-sm font-medium text-foreground/70">
                {t("alogin.password")}
              </label>
              <div className="relative">
                <Lock className="absolute left-3 top-1/2 -translate-y-1/2 h-5 w-5 text-muted-foreground" />
                <Input
                  id="admin-password"
                  type="password"
                  placeholder={t("alogin.passwordPlaceholder")}
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  disabled={loading}
                  className="pl-10"
                  autoComplete="current-password"
                  required
                />
              </div>
            </div>

            {error && (
              <div className="p-3 bg-red-50 border border-red-200 rounded-lg text-red-700 text-sm">
                {error}
              </div>
            )}

            <Button type="submit" disabled={loading || !email || !password} className="w-full">
              {loading ? t("common.signingIn") : t("common.signIn")}
            </Button>

            <button
              type="button"
              onClick={() => switchMode("forgot")}
              className="block w-full text-center text-xs text-primary hover:underline"
            >
              {t("reset.forgotLink")}
            </button>

            <button
              type="button"
              onClick={() => switchMode("setup")}
              className="block w-full text-center text-xs text-primary hover:underline"
            >
              {t("alogin.firstTime")}
            </button>
          </form>
        ) : mode === "forgot" ? (
          <form onSubmit={handleForgot} className="space-y-4 text-left">
            <p className="text-xs text-muted-foreground text-center">{t("reset.forgotDesc")}</p>
            <div className="space-y-2">
              <label htmlFor="forgot-email" className="block text-sm font-medium text-foreground/70">
                {t("common.email")}
              </label>
              <div className="relative">
                <Mail className="absolute left-3 top-1/2 -translate-y-1/2 h-5 w-5 text-muted-foreground" />
                <Input
                  id="forgot-email"
                  type="email"
                  placeholder={t("alogin.emailPlaceholder")}
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  disabled={loading || forgotSent}
                  className="pl-10"
                  autoComplete="username"
                  required
                />
              </div>
            </div>

            {forgotSent && (
              <div className="p-3 bg-green-50 border border-green-200 rounded-lg text-green-800 text-sm">
                {t("reset.sent")}
              </div>
            )}

            {error && (
              <div className="p-3 bg-red-50 border border-red-200 rounded-lg text-red-700 text-sm">
                {error}
              </div>
            )}

            {!forgotSent && (
              <Button type="submit" disabled={loading || !email} className="w-full">
                {loading ? t("reset.sending") : t("reset.send")}
              </Button>
            )}

            <button
              type="button"
              onClick={() => switchMode("login")}
              className="block w-full text-center text-xs text-primary hover:underline"
            >
              {t("alogin.backToLogin")}
            </button>
          </form>
        ) : (
          <form onSubmit={handleSetup} className="space-y-4 text-left">
            <p className="text-xs text-muted-foreground text-center">{t("alogin.setupDesc")}</p>
            <div className="space-y-2">
              <label htmlFor="setup-company" className="block text-sm font-medium text-foreground/70">
                {t("alogin.company")}
              </label>
              <select
                id="setup-company"
                value={companyId}
                onChange={(e) => setCompanyId(e.target.value)}
                disabled={loading}
                required
                className="w-full h-10 rounded-md border border-input bg-background px-3 text-sm"
              >
                <option value="">{t("alogin.selectCompany")}</option>
                {companies.map((c) => (
                  <option key={c.id} value={String(c.id)}>{c.name}</option>
                ))}
              </select>
            </div>
            <div className="space-y-2">
              <label htmlFor="setup-code" className="block text-sm font-medium text-foreground/70">
                {t("alogin.setupCode")}
              </label>
              <div className="relative">
                <KeyRound className="absolute left-3 top-1/2 -translate-y-1/2 h-5 w-5 text-muted-foreground" />
                <Input
                  id="setup-code"
                  type="password"
                  placeholder={t("alogin.setupCodePlaceholder")}
                  value={setupCode}
                  onChange={(e) => setSetupCode(e.target.value)}
                  disabled={loading}
                  className="pl-10"
                  autoComplete="off"
                  required
                />
              </div>
              <p className="text-xs text-muted-foreground">{t("alogin.setupCodeHint")}</p>
            </div>
            <div className="space-y-2">
              <label htmlFor="setup-email" className="block text-sm font-medium text-foreground/70">
                {t("common.email")}
              </label>
              <Input
                id="setup-email"
                type="email"
                placeholder={t("alogin.emailPlaceholder")}
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                disabled={loading}
                autoComplete="username"
                required
              />
            </div>
            <div className="space-y-2">
              <label htmlFor="setup-password" className="block text-sm font-medium text-foreground/70">
                {t("alogin.newPassword")}
              </label>
              <Input
                id="setup-password"
                type="password"
                placeholder={t("alogin.passwordMinHint")}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                disabled={loading}
                minLength={8}
                autoComplete="new-password"
                required
              />
            </div>
            <div className="space-y-2">
              <label htmlFor="setup-confirm" className="block text-sm font-medium text-foreground/70">
                {t("alogin.confirmPassword")}
              </label>
              <Input
                id="setup-confirm"
                type="password"
                value={confirm}
                onChange={(e) => setConfirm(e.target.value)}
                disabled={loading}
                minLength={8}
                autoComplete="new-password"
                required
              />
            </div>

            {error && (
              <div className="p-3 bg-red-50 border border-red-200 rounded-lg text-red-700 text-sm">
                {error}
              </div>
            )}

            <Button
              type="submit"
              disabled={loading || !companyId || !setupCode || !email || !password || !confirm}
              className="w-full"
            >
              {loading ? t("alogin.creating") : t("alogin.createAccount")}
            </Button>

            <button
              type="button"
              onClick={() => switchMode("login")}
              className="block w-full text-center text-xs text-primary hover:underline"
            >
              {t("alogin.backToLogin")}
            </button>
          </form>
        )}

        <button
          onClick={() => setPortalChoice(null)}
          className="text-xs text-primary hover:underline"
        >
          {t("common.backToPortal")}
        </button>
      </div>
    </div>
  );
}
