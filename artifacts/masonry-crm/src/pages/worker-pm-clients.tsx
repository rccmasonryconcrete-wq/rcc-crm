import { useState, useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { Search, Mail, Phone, MapPin } from "lucide-react";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { Badge } from "@/components/ui/badge";
import { PMPageShell, pmFetch } from "./worker-pm-shared";
import { useT } from "@/lib/i18n";

interface PMClient {
  id: number;
  firstName: string;
  lastName: string;
  company: string | null;
  email: string | null;
  phone: string | null;
  address: string | null;
  city: string | null;
  state: string | null;
  status: string;
  updatedAt: string;
}

// Read-only client database for PMs. Searchable by name / company /
// email / phone so it stays usable on phones with hundreds of clients.
export default function WorkerPMClients() {
  const t = useT();
  const [query, setQuery] = useState("");
  const { data, isLoading } = useQuery<PMClient[]>({
    queryKey: ["pm-clients"],
    queryFn: () => pmFetch<PMClient[]>("/worker-portal/pm/clients"),
  });

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return data ?? [];
    return (data ?? []).filter(c => {
      const hay = [
        c.firstName, c.lastName, c.company, c.email, c.phone, c.address, c.city, c.state,
      ].filter(Boolean).join(" ").toLowerCase();
      return hay.includes(q);
    });
  }, [data, query]);

  return (
    <PMPageShell title={`${t("pmClients.title")}${data ? ` (${data.length})` : ""}`}>
      <div className="space-y-3">
        <div className="relative">
          <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground" />
          <Input
            value={query}
            onChange={e => setQuery(e.target.value)}
            placeholder={t("pmClients.searchPlaceholder")}
            className="pl-9 rounded-xl h-11 bg-card"
            data-testid="input-pm-client-search"
          />
        </div>

        {isLoading ? (
          <div className="space-y-2">
            {[0,1,2].map(i => <Skeleton key={i} className="h-20 rounded-2xl" />)}
          </div>
        ) : filtered.length === 0 ? (
          <div className="text-center text-sm text-muted-foreground py-12">
            {query ? t("pmClients.noMatch") : t("pmClients.empty")}
          </div>
        ) : (
          <ul className="space-y-2">
            {filtered.map(c => {
              const fullName = `${c.firstName} ${c.lastName}`.trim() || t("common.noName");
              const cityState = [c.city, c.state].filter(Boolean).join(", ");
              return (
                <li
                  key={c.id}
                  className="bg-card border border-border/50 rounded-2xl p-3 shadow-sm space-y-1"
                  data-testid={`pm-client-${c.id}`}
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <div className="font-semibold text-foreground truncate">{fullName}</div>
                      {c.company && <div className="text-xs text-muted-foreground truncate">{c.company}</div>}
                    </div>
                    {c.status !== "active" && (
                      <Badge variant="outline" className="text-[10px] uppercase shrink-0">{c.status}</Badge>
                    )}
                  </div>
                  <div className="flex flex-wrap gap-x-3 gap-y-1 text-xs text-muted-foreground">
                    {c.phone && (
                      <a href={`tel:${c.phone}`} className="inline-flex items-center gap-1 hover:text-foreground" data-testid={`link-pm-client-phone-${c.id}`}>
                        <Phone className="h-3 w-3" /> {c.phone}
                      </a>
                    )}
                    {c.email && (
                      <a href={`mailto:${c.email}`} className="inline-flex items-center gap-1 hover:text-foreground truncate" data-testid={`link-pm-client-email-${c.id}`}>
                        <Mail className="h-3 w-3" /> {c.email}
                      </a>
                    )}
                  </div>
                  {(c.address || cityState) && (
                    <div className="text-xs text-muted-foreground flex items-start gap-1">
                      <MapPin className="h-3 w-3 mt-0.5 shrink-0" />
                      <span className="truncate">{[c.address, cityState].filter(Boolean).join(" · ")}</span>
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </PMPageShell>
  );
}
