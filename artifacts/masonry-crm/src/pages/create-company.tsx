import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useAuthContext } from "@/components/auth-provider";
import { useT } from "@/lib/i18n";
import { Building2, Check, AlertCircle, ArrowLeft } from "lucide-react";
import { readJsonSafe, errorMessageFrom } from "@/lib/safeJson";

const BASE = import.meta.env.BASE_URL.replace(/\/$/, "");

export default function CreateCompany() {
  const t = useT();
  const { setPortalChoice } = useAuthContext();
  const [name, setName] = useState("");
  const [adminEmail, setAdminEmail] = useState("");
  const [adminPassword, setAdminPassword] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [success, setSuccess] = useState("");

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    setError("");
    setSuccess("");
    setLoading(true);

    try {
      const res = await fetch(`${BASE}/api/auth/companies`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({ name, adminEmail, adminPassword }),
      });

      const data = await readJsonSafe(res);
      if (!res.ok || !data) {
        throw new Error(errorMessageFrom(data) || t("settings.create.failed"));
      }

      setSuccess(t("cc.success", { name: String(data.name ?? name) }));
      setName("");
      setAdminEmail("");
      setAdminPassword("");
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : t("settings.create.failed"));
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="flex min-h-screen items-center justify-center bg-background p-6">
      <div className="max-w-md w-full space-y-6">
        <div className="text-center space-y-2">
          <div className="flex justify-center mb-4">
            <img
              src={`${import.meta.env.BASE_URL.replace(/\/$/, "")}/api/branding/logo`}
              alt={t("common.logoAlt")}
              className="h-20 w-auto object-contain"
            />
          </div>
          <div className="flex items-center justify-center gap-2">
            <Building2 className="h-6 w-6 text-primary" />
            <h1 className="text-2xl font-bold">{t("settings.create.title")}</h1>
          </div>
          <p className="text-sm text-muted-foreground">
            {t("cc.desc")}
          </p>
        </div>

        {success && (
          <div className="flex items-start gap-3 p-4 bg-green-50 dark:bg-green-950/30 border border-green-200 dark:border-green-800 rounded-xl text-green-700 dark:text-green-400 text-sm">
            <Check className="h-5 w-5 shrink-0 mt-0.5" />
            <div>
              <p>{success}</p>
              <Button
                variant="link"
                className="text-green-700 dark:text-green-400 p-0 h-auto mt-2"
                onClick={() => setPortalChoice("admin")}
              >
                {t("cc.loginNow")}
              </Button>
            </div>
          </div>
        )}

        <form onSubmit={handleCreate} className="space-y-4 rounded-xl border bg-card p-6">
          <div className="space-y-2">
            <label className="text-sm font-medium">{t("settings.create.nameLabel")}</label>
            <Input
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder={t("settings.create.namePlaceholder")}
              required
            />
          </div>

          <div className="space-y-2">
            <label className="text-sm font-medium">{t("settings.create.adminEmailLabel")}</label>
            <Input
              type="email"
              value={adminEmail}
              onChange={(e) => setAdminEmail(e.target.value)}
              placeholder={t("alogin.emailPlaceholder")}
              autoComplete="username"
              required
            />
          </div>

          <div className="space-y-2">
            <label className="text-sm font-medium">{t("settings.create.adminPasswordLabel")}</label>
            <Input
              type="password"
              value={adminPassword}
              onChange={(e) => setAdminPassword(e.target.value)}
              placeholder={t("alogin.passwordMinHint")}
              required
              minLength={8}
              autoComplete="new-password"
            />
            <p className="text-xs text-muted-foreground">{t("cc.credsHint")}</p>
          </div>

          <p className="text-xs text-muted-foreground">
            {t("cc.workersHint")}
          </p>

          {error && (
            <div className="flex items-start gap-3 p-3 bg-red-50 dark:bg-red-950/30 border border-red-200 dark:border-red-800 rounded-lg text-red-700 dark:text-red-400 text-sm">
              <AlertCircle className="h-4 w-4 shrink-0 mt-0.5" />
              <span>{error}</span>
            </div>
          )}

          <Button type="submit" disabled={loading || !name || !adminEmail || !adminPassword} className="w-full">
            {loading ? t("settings.create.creating") : t("settings.create.submit")}
          </Button>
        </form>

        <button
          onClick={() => setPortalChoice(null)}
          className="flex items-center gap-1 text-xs text-primary hover:underline mx-auto"
        >
          <ArrowLeft className="h-3 w-3" />
          {t("common.backToPortal")}
        </button>
      </div>
    </div>
  );
}
