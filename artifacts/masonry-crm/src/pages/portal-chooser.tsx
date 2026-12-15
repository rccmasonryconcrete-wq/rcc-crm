import { Shield, HardHat, UserPlus, Building2 } from "lucide-react";
import { useLocation } from "wouter";
import { useAuthContext } from "@/components/auth-provider";
import { useT } from "@/lib/i18n";

export default function PortalChooser() {
  const t = useT();
  const { setPortalChoice } = useAuthContext();
  const [, setLocation] = useLocation();

  return (
    <div className="flex h-screen items-center justify-center bg-background">
      <div className="max-w-2xl mx-auto px-6 w-full">
        <div className="text-center space-y-2 mb-10">
          <div className="flex justify-center mb-4">
            <img
              src={`${import.meta.env.BASE_URL.replace(/\/$/, "")}/api/branding/logo`}
              alt={t("common.logoAlt")}
              className="h-24 w-auto object-contain"
            />
          </div>
          <p className="text-muted-foreground">
            {t("chooser.subtitle")}
          </p>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
          <button
            onClick={() => setPortalChoice("admin")}
            className="group relative flex flex-col items-center gap-4 p-8 rounded-2xl border-2 border-border bg-card hover:border-primary hover:shadow-lg hover:shadow-primary/10 transition-all duration-200"
          >
            <div className="h-14 w-14 rounded-xl bg-primary/10 flex items-center justify-center group-hover:bg-primary/20 transition-colors">
              <Shield className="h-7 w-7 text-primary" />
            </div>
            <div className="space-y-1.5 text-center">
              <h2 className="text-lg font-display font-bold text-foreground">{t("chooser.admin.title")}</h2>
              <p className="text-xs text-muted-foreground leading-relaxed">
                {t("chooser.admin.desc")}
              </p>
            </div>
            <span className="text-[10px] uppercase tracking-wider font-medium text-muted-foreground/60 mt-1">
              {t("chooser.pinRequired")}
            </span>
          </button>

          <button
            onClick={() => setPortalChoice("employee")}
            className="group relative flex flex-col items-center gap-4 p-8 rounded-2xl border-2 border-border bg-card hover:border-blue-500 hover:shadow-lg hover:shadow-blue-500/10 transition-all duration-200"
          >
            <div className="h-14 w-14 rounded-xl bg-blue-500/10 flex items-center justify-center group-hover:bg-blue-500/20 transition-colors">
              <HardHat className="h-7 w-7 text-blue-500" />
            </div>
            <div className="space-y-1.5 text-center">
              <h2 className="text-lg font-display font-bold text-foreground">{t("chooser.employee.title")}</h2>
              <p className="text-xs text-muted-foreground leading-relaxed">
                {t("chooser.employee.desc")}
              </p>
            </div>
            <span className="text-[10px] uppercase tracking-wider font-medium text-muted-foreground/60 mt-1">
              {t("chooser.pinRequired")}
            </span>
          </button>

          <button
            onClick={() => setLocation("/apply")}
            className="group relative flex flex-col items-center gap-4 p-8 rounded-2xl border-2 border-border bg-card hover:border-green-500 hover:shadow-lg hover:shadow-green-500/10 transition-all duration-200"
          >
            <div className="h-14 w-14 rounded-xl bg-green-500/10 flex items-center justify-center group-hover:bg-green-500/20 transition-colors">
              <UserPlus className="h-7 w-7 text-green-500" />
            </div>
            <div className="space-y-1.5 text-center">
              <h2 className="text-lg font-display font-bold text-foreground">{t("chooser.newEmployee.title")}</h2>
              <p className="text-xs text-muted-foreground leading-relaxed">
                {t("chooser.newEmployee.desc")}
              </p>
            </div>
            <span className="text-[10px] uppercase tracking-wider font-medium text-muted-foreground/60 mt-1">
              {t("chooser.createAccount")}
            </span>
          </button>
          <button
            onClick={() => setPortalChoice("setup")}
            className="group relative flex flex-col items-center gap-4 p-8 rounded-2xl border-2 border-border bg-card hover:border-amber-500 hover:shadow-lg hover:shadow-amber-500/10 transition-all duration-200"
          >
            <div className="h-14 w-14 rounded-xl bg-amber-500/10 flex items-center justify-center group-hover:bg-amber-500/20 transition-colors">
              <Building2 className="h-7 w-7 text-amber-500" />
            </div>
            <div className="space-y-1.5 text-center">
              <h2 className="text-lg font-display font-bold text-foreground">{t("chooser.newCompany.title")}</h2>
              <p className="text-xs text-muted-foreground leading-relaxed">
                {t("chooser.newCompany.desc")}
              </p>
            </div>
            <span className="text-[10px] uppercase tracking-wider font-medium text-muted-foreground/60 mt-1">
              {t("chooser.setup")}
            </span>
          </button>
        </div>
      </div>
    </div>
  );
}
