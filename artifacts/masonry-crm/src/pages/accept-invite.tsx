import { useEffect, useState } from "react";
import { useLocation, useParams } from "wouter";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Lock, CheckCircle2, AlertCircle } from "lucide-react";
import { useT, LanguageToggleHeader } from "@/lib/i18n";
import { useAuthContext } from "@/components/auth-provider";

const BASE = import.meta.env.BASE_URL.replace(/\/$/, "");

// Public token-gated page reached from a teammate-invite email. The invitee
// sets a password; on success the API starts their admin session, so we
// refresh auth state and land them straight in the admin portal.
export default function AcceptInvite() {
  const t = useT();
  const { token } = useParams<{ token: string }>();
  const [, navigate] = useLocation();
  const { setPortalChoice, refreshPinStatus } = useAuthContext();
  const [checking, setChecking] = useState(true);
  const [inviteEmail, setInviteEmail] = useState<string | null>(null);
  const [companyName, setCompanyName] = useState<string | null>(null);
  const [invalid, setInvalid] = useState("");
  const [name, setName] = useState("");
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [done, setDone] = useState(false);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch(`${BASE}/api/auth/invites/lookup/${token}`, { credentials: "include" });
        const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
        if (cancelled) return;
        if (!res.ok) {
          setInvalid(t("invite.invalidLink"));
        } else {
          setInviteEmail(typeof body.email === "string" ? body.email : null);
          setCompanyName(typeof body.companyName === "string" ? body.companyName : null);
          if (typeof body.name === "string" && body.name) setName(body.name);
        }
      } catch {
        if (!cancelled) setInvalid(t("invite.invalidLink"));
      } finally {
        if (!cancelled) setChecking(false);
      }
    })();
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError("");
    if (password !== confirm) {
      setError(t("alogin.passwordMismatch"));
      return;
    }
    setLoading(true);
    try {
      const res = await fetch(`${BASE}/api/auth/accept-invite`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({ token, password, name: name.trim() || undefined }),
      });
      const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      if (!res.ok) {
        const msg = typeof body.error === "string" ? body.error : "";
        throw new Error(
          /invalid, expired, or already used/i.test(msg) || !msg ? t("invite.invalidLink") : msg,
        );
      }
      setDone(true);
      // The API already stamped the admin session — flip the SPA into the
      // admin portal and refresh auth state.
      setPortalChoice("admin");
      await refreshPinStatus();
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : t("invite.invalidLink"));
    } finally {
      setLoading(false);
    }
  };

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
          {checking ? (
            <p className="text-sm text-muted-foreground text-center">{t("common.loading")}</p>
          ) : invalid ? (
            <div className="space-y-4 text-center">
              <AlertCircle className="h-10 w-10 text-destructive mx-auto" />
              <h2 className="text-base font-semibold">{t("invite.invalidTitle")}</h2>
              <p className="text-sm text-muted-foreground">{invalid}</p>
              <Button onClick={() => navigate("/login")} variant="outline" className="w-full h-11 rounded-xl">
                {t("reset.goToSignIn")}
              </Button>
            </div>
          ) : done ? (
            <div className="space-y-4 text-center">
              <CheckCircle2 className="h-10 w-10 text-green-600 mx-auto" />
              <h2 className="text-base font-semibold">{t("invite.successTitle")}</h2>
              <p className="text-sm text-muted-foreground">{t("invite.successDesc")}</p>
              <Button onClick={() => navigate("/")} className="w-full h-11 rounded-xl">
                {t("invite.goToApp")}
              </Button>
            </div>
          ) : (
            <form onSubmit={handleSubmit} className="space-y-4">
              <div className="space-y-1">
                <h2 className="text-base font-semibold">{t("invite.title")}</h2>
                <p className="text-xs text-muted-foreground">
                  {companyName
                    ? t("invite.descCompany", { company: companyName })
                    : t("invite.desc")}
                </p>
                {inviteEmail && (
                  <p className="text-xs text-muted-foreground">
                    {t("invite.forEmail", { email: inviteEmail })}
                  </p>
                )}
              </div>
              <div className="space-y-2">
                <label htmlFor="invite-name" className="text-sm font-medium text-foreground">
                  {t("invite.nameLabel")} <span className="text-muted-foreground">{t("common.optional")}</span>
                </label>
                <Input
                  id="invite-name"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  className="rounded-xl h-11 bg-background"
                  autoComplete="name"
                />
              </div>
              <div className="space-y-2">
                <label htmlFor="invite-password" className="text-sm font-medium text-foreground flex items-center gap-1.5">
                  <Lock className="h-3.5 w-3.5 text-muted-foreground" /> {t("alogin.newPassword")}
                </label>
                <Input
                  id="invite-password"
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
                <label htmlFor="invite-confirm" className="text-sm font-medium text-foreground flex items-center gap-1.5">
                  <Lock className="h-3.5 w-3.5 text-muted-foreground" /> {t("alogin.confirmPassword")}
                </label>
                <Input
                  id="invite-confirm"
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
                {loading ? t("invite.submitting") : t("invite.submit")}
              </Button>
            </form>
          )}
        </div>
      </div>
    </div>
  );
}
