import { useEffect, useMemo, useState } from "react";
import { useLocation, useRoute } from "wouter";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Mail, User, CheckCircle, AlertCircle } from "lucide-react";
import { useT } from "@/lib/i18n";

const BASE = import.meta.env.BASE_URL.replace(/\/$/, "");
const ADMIN_EMAIL = "rccmanagement@outlook.com";

export default function EmployeeApply() {
  const t = useT();
  const [matchedLocked, params] = useRoute<{ companyId: string }>("/apply/:companyId");
  const [, setLocation] = useLocation();

  const lockedCompanyId = useMemo(() => {
    if (!matchedLocked || !params?.companyId) return null;
    const n = parseInt(params.companyId, 10);
    return Number.isInteger(n) && n > 0 ? n : null;
  }, [matchedLocked, params?.companyId]);

  const invalidCompanyParam = matchedLocked && lockedCompanyId === null;

  const [email, setEmail] = useState("");
  const [fullName, setFullName] = useState("");
  const [companies, setCompanies] = useState<{ id: number; name: string }[]>([]);
  const [companiesLoaded, setCompaniesLoaded] = useState(false);
  const [companiesFetchFailed, setCompaniesFetchFailed] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [submitted, setSubmitted] = useState(false);

  useEffect(() => {
    fetch(`${BASE}/api/auth/companies`, { credentials: "include" })
      .then((r) => {
        if (!r.ok) throw new Error("Request failed");
        return r.json();
      })
      .then((data: { id: number; name: string }[]) => {
        setCompanies(data);
        setCompaniesLoaded(true);
      })
      .catch(() => {
        setCompaniesFetchFailed(true);
        setCompaniesLoaded(true);
      });
  }, []);

  useEffect(() => {
    if (matchedLocked) return;
    if (typeof window === "undefined") return;
    const queryCompanyId = new URLSearchParams(window.location.search).get("companyId");
    if (!queryCompanyId) return;
    const n = parseInt(queryCompanyId, 10);
    if (Number.isInteger(n) && n > 0) {
      setLocation(`/apply/${n}`, { replace: true });
    }
  }, [matchedLocked, setLocation]);

  useEffect(() => {
    if (matchedLocked) return;
    if (!companiesLoaded) return;
    if (companies.length === 1) {
      setLocation(`/apply/${companies[0].id}`, { replace: true });
    }
  }, [matchedLocked, companiesLoaded, companies, setLocation]);

  const lockedCompany = useMemo(() => {
    if (lockedCompanyId === null) return null;
    return companies.find((c) => c.id === lockedCompanyId) ?? null;
  }, [companies, lockedCompanyId]);

  const lockedCompanyMissing =
    lockedCompanyId !== null &&
    companiesLoaded &&
    !companiesFetchFailed &&
    lockedCompany === null;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError("");
    if (lockedCompanyId === null) {
      setError(t("apply.err.companyRequired"));
      return;
    }
    setLoading(true);

    try {
      const res = await fetch(`${BASE}/api/applications/${lockedCompanyId}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({ email, fullName }),
      });

      if (!res.ok) {
        const data = (await res.json()) as { error?: string };
        throw new Error(data.error || t("apply.err.submitFailed"));
      }

      setSubmitted(true);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : t("apply.err.submissionFailed"));
    } finally {
      setLoading(false);
    }
  };

  if (submitted) {
    return (
      <div className="flex h-screen items-center justify-center bg-background">
        <div className="text-center space-y-6 max-w-md mx-auto px-6">
          <div className="flex justify-center">
            <div className="h-16 w-16 rounded-full bg-green-100 flex items-center justify-center">
              <CheckCircle className="h-8 w-8 text-green-600" />
            </div>
          </div>
          <div className="space-y-2">
            <h1 className="text-2xl font-display font-bold tracking-tight">{t("apply.submitted.title")}</h1>
            <p className="text-muted-foreground">
              {t("apply.submitted.desc")}
            </p>
          </div>
          <div className="bg-red-50 border border-red-300 rounded-xl p-4 text-left">
            <p className="text-sm font-medium text-red-900 mb-1">{t("apply.forms.importantTitle")}</p>
            <p className="text-sm text-red-800">
              {t("apply.forms.sendTo")}{" "}
              <a href={`mailto:${ADMIN_EMAIL}`} className="font-medium underline">{ADMIN_EMAIL}</a>
            </p>
          </div>
        </div>
      </div>
    );
  }

  if (invalidCompanyParam || lockedCompanyMissing) {
    return (
      <div className="flex h-screen items-center justify-center bg-background">
        <div className="max-w-sm mx-auto px-6 w-full space-y-6 text-center">
          <div className="flex justify-center">
            <div className="h-16 w-16 rounded-full bg-red-100 flex items-center justify-center">
              <AlertCircle className="h-8 w-8 text-red-600" />
            </div>
          </div>
          <div className="space-y-2">
            <h1 className="text-2xl font-display font-bold tracking-tight">{t("apply.invalid.title")}</h1>
            <p className="text-muted-foreground">
              {t("apply.invalid.desc")}
            </p>
          </div>
          <Button variant="outline" onClick={() => setLocation("/apply")}>
            {t("apply.chooseCompany")}
          </Button>
        </div>
      </div>
    );
  }

  if (lockedCompanyId === null) {
    return (
      <div className="flex h-screen items-center justify-center bg-background">
        <div className="max-w-sm mx-auto px-6 w-full space-y-8">
          <div className="text-center space-y-2">
            <div className="flex justify-center mb-4">
              <img
                src={`${import.meta.env.BASE_URL.replace(/\/$/, "")}/api/branding/logo`}
                alt={t("common.logoAlt")}
                className="h-24 w-auto object-contain"
              />
            </div>
            <p className="text-muted-foreground">{t("apply.heading")}</p>
          </div>

          {!companiesLoaded ? (
            <p className="text-center text-sm text-muted-foreground">{t("apply.loadingCompanies")}</p>
          ) : companiesFetchFailed ? (
            <p className="text-center text-sm text-muted-foreground">
              {t("apply.loadFailed")}
            </p>
          ) : companies.length === 0 ? (
            <p className="text-center text-sm text-muted-foreground">
              {t("apply.noCompanies")}
            </p>
          ) : (
            <div className="space-y-2">
              <label htmlFor="company" className="block text-sm font-medium text-foreground/70">
                {t("apply.selectCompanyLabel")}
              </label>
              <select
                id="company"
                value=""
                onChange={(e) => {
                  if (e.target.value) setLocation(`/apply/${e.target.value}`);
                }}
                className="flex h-10 w-full rounded-md border border-input bg-background px-3 py-2 text-sm ring-offset-background focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <option value="">{t("apply.selectCompanyPlaceholder")}</option>
                {companies.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                  </option>
                ))}
              </select>
            </div>
          )}
        </div>
      </div>
    );
  }

  return (
    <div className="flex h-screen items-center justify-center bg-background">
      <div className="max-w-sm mx-auto px-6 w-full space-y-8">
        <div className="text-center space-y-2">
          <div className="flex justify-center mb-4">
            <img
              src={`${import.meta.env.BASE_URL.replace(/\/$/, "")}/api/branding/logo`}
              alt={t("common.logoAlt")}
              className="h-24 w-auto object-contain"
            />
          </div>
          <p className="text-muted-foreground">{t("apply.heading")}</p>
          {lockedCompany ? (
            <p className="text-sm font-medium text-foreground">
              {t("apply.applyingTo")} <span className="font-semibold">{lockedCompany.name}</span>
            </p>
          ) : companiesFetchFailed ? (
            <p className="text-sm text-muted-foreground">
              {t("apply.cantVerify")}
            </p>
          ) : (
            <p className="text-sm text-muted-foreground">{t("apply.loadingDetails")}</p>
          )}
        </div>

        <form onSubmit={handleSubmit} className="space-y-4">
          <div className="space-y-2">
            <label htmlFor="fullName" className="block text-sm font-medium text-foreground/70">
              {t("common.fullName")}
            </label>
            <div className="relative">
              <User className="absolute left-3 top-1/2 -translate-y-1/2 h-5 w-5 text-muted-foreground" />
              <Input
                id="fullName"
                type="text"
                placeholder={t("apply.namePlaceholder")}
                value={fullName}
                onChange={(e) => setFullName(e.target.value)}
                disabled={loading}
                className="pl-10"
                required
              />
            </div>
          </div>

          <div className="space-y-2">
            <label htmlFor="email" className="block text-sm font-medium text-foreground/70">
              {t("apply.emailAddress")}
            </label>
            <div className="relative">
              <Mail className="absolute left-3 top-1/2 -translate-y-1/2 h-5 w-5 text-muted-foreground" />
              <Input
                id="email"
                type="email"
                placeholder={t("apply.emailPlaceholder")}
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                disabled={loading}
                className="pl-10"
                required
              />
            </div>
          </div>

          {error && (
            <div className="p-3 bg-red-50 border border-red-200 rounded-lg text-red-700 text-sm">
              {error}
            </div>
          )}

          <Button type="submit" disabled={loading || !email || !fullName} className="w-full">
            {loading ? t("common.submitting") : t("apply.submit")}
          </Button>
        </form>

        <div className="bg-blue-50 border border-blue-200 rounded-xl p-4">
          <p className="text-sm font-medium text-blue-800 mb-1">{t("apply.forms.title")}</p>
          <p className="text-xs text-blue-700">
            {t("apply.forms.sendTo")}{" "}
            <a href={`mailto:${ADMIN_EMAIL}`} className="font-medium underline">{ADMIN_EMAIL}</a>
          </p>
        </div>
      </div>
    </div>
  );
}
