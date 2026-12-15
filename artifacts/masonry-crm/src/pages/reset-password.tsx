import { useState } from "react";
import { useLocation, useParams } from "wouter";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Lock, CheckCircle2 } from "lucide-react";
import { useT, LanguageToggleHeader } from "@/lib/i18n";

const BASE = import.meta.env.BASE_URL.replace(/\/$/, "");

// Public token-gated page reached from the "forgot password" email. Works
// for both admin (users) and worker accounts — the API resolves the token
// to the right table; the `?portal=` query only steers where the success
// screen's "Go to sign in" button lands.
export default function ResetPassword() {
  const t = useT();
  const { token } = useParams<{ token: string }>();
  const [, navigate] = useLocation();
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [done, setDone] = useState(false);
  const [portal, setPortal] = useState<string>(() => {
    const params = new URLSearchParams(window.location.search);
    return params.get("portal") === "worker" ? "worker" : "admin";
  });

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError("");
    if (password !== confirm) {
      setError(t("alogin.passwordMismatch"));
      return;
    }
    setLoading(true);
    try {
      const res = await fetch(`${BASE}/api/auth/reset-password`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token, newPassword: password }),
      });
      const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      if (!res.ok) {
        throw new Error(typeof body.error === "string" ? body.error : t("reset.invalidLink"));
      }
      if (body.portal === "worker" || body.portal === "admin") setPortal(body.portal as string);
      setDone(true);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : t("reset.invalidLink"));
    } finally {
      setLoading(false);
    }
  };

  const signInPath = portal === "worker" ? "/worker-portal" : "/login";

  return (
    <div className="min-h-screen bg-background flex items-center justify-center p-4">
      <div className="absolute top-3 right-3">
        <LanguageToggleHeader />
      </div>
      <div className="w-full max-w-sm">
        <div className="text-center mb-8">
          <div className="flex justify-center mb-4">
            <img
              src={`${BASE}/api/branding/logo`}
              alt={t("common.logoAlt")}
              className="h-24 w-auto object-contain"
            />
          </div>
        </div>
        <div className="bg-card rounded-2xl border border-border/50 shadow-lg p-6">
          {done ? (
            <div className="space-y-4 text-center">
              <CheckCircle2 className="h-10 w-10 text-green-600 mx-auto" />
              <h2 className="text-base font-semibold">{t("reset.successTitle")}</h2>
              <p className="text-sm text-muted-foreground">{t("reset.successDesc")}</p>
              <Button onClick={() => navigate(signInPath)} className="w-full h-11 rounded-xl">
                {t("reset.goToSignIn")}
              </Button>
            </div>
          ) : (
            <form onSubmit={handleSubmit} className="space-y-4">
              <div className="space-y-1">
                <h2 className="text-base font-semibold">{t("reset.newTitle")}</h2>
                <p className="text-xs text-muted-foreground">{t("reset.newDesc")}</p>
              </div>
              <div className="space-y-2">
                <label htmlFor="reset-password" className="text-sm font-medium text-foreground flex items-center gap-1.5">
                  <Lock className="h-3.5 w-3.5 text-muted-foreground" /> {t("alogin.newPassword")}
                </label>
                <Input
                  id="reset-password"
                  type="password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  className="rounded-xl h-11 bg-background"
                  placeholder={t("alogin.passwordMinHint")}
                  minLength={8}
                  autoComplete="new-password"
                  required
                />
              </div>
              <div className="space-y-2">
                <label htmlFor="reset-confirm" className="text-sm font-medium text-foreground flex items-center gap-1.5">
                  <Lock className="h-3.5 w-3.5 text-muted-foreground" /> {t("alogin.confirmPassword")}
                </label>
                <Input
                  id="reset-confirm"
                  type="password"
                  value={confirm}
                  onChange={(e) => setConfirm(e.target.value)}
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
              <Button
                type="submit"
                disabled={loading || !password || !confirm}
                className="w-full h-11 rounded-xl bg-primary text-white font-semibold"
              >
                {loading ? t("reset.submitting") : t("reset.submit")}
              </Button>
            </form>
          )}
        </div>
      </div>
    </div>
  );
}
