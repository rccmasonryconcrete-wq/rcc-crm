import { type ReactNode, useEffect } from "react";
import { useLocation } from "wouter";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useT } from "@/lib/i18n";

const BASE = import.meta.env.BASE_URL.replace(/\/$/, "");

export function pmAuthHeaders(): HeadersInit {
  const token = localStorage.getItem("workerToken") ?? "";
  return { "Content-Type": "application/json", Authorization: `Bearer ${token}` };
}

export async function pmFetch<T = unknown>(path: string, options?: RequestInit): Promise<T> {
  const res = await fetch(`${BASE}/api${path}`, {
    headers: pmAuthHeaders(),
    ...options,
  });
  const body = await res.json().catch(() => ({})) as Record<string, unknown>;
  if (!res.ok) throw new Error(typeof body.error === "string" ? body.error : `Request failed (${res.status})`);
  return body as T;
}

export interface WorkerMe {
  id: number;
  name: string;
  email: string;
  status: string;
  role: "member" | "foreman" | "project_manager";
}

// Shared gate + header for every PM page in the worker portal. Handles:
//  - Redirecting back to /worker-portal if there's no token, or back to
//    the regular worker Jobs section if the token belongs to a non-PM
//    (so a member who somehow guesses a PM url is bounced rather than
//    seeing a 403 fetch error).
//  - Renders the page title. Navigation chrome (language toggle, logout,
//    section links) lives in the shared left sidebar now, so the old
//    back-to-hub top bar is gone.
export function PMPageShell({
  title,
  children,
}: {
  title: string;
  children: ReactNode;
}) {
  const [, navigate] = useLocation();
  const qc = useQueryClient();
  const t = useT();

  // staleTime: 0 + refetchOnMount: "always" force a fresh `/me` check on
  // every PM page render. Without this, a stale 5-minute cache could let
  // a non-PM (or a previous user on the same device) see PM content for
  // up to five minutes after they sign in. Belt-and-braces: we also call
  // `qc.clear()` on every login/logout, but PM pages are sensitive
  // enough to warrant defence-in-depth.
  const { data: me, isLoading, isError } = useQuery<WorkerMe>({
    queryKey: ["worker-me"],
    queryFn: () => pmFetch<WorkerMe>("/worker-portal/me"),
    staleTime: 0,
    refetchOnMount: "always",
  });

  useEffect(() => {
    if (!localStorage.getItem("workerToken")) {
      navigate("/worker-portal");
      return;
    }
    if (isError) {
      // Token is bad. Bounce to login and drop every cached query so a
      // stale identity from a previous session can't be reused.
      localStorage.removeItem("workerToken");
      localStorage.removeItem("workerName");
      localStorage.removeItem("workerId");
      localStorage.removeItem("workerRole");
      qc.clear();
      navigate("/worker-portal");
      return;
    }
    if (me && me.role !== "project_manager" && me.role !== "foreman") {
      // Cache is now confirmed-fresh and the user isn't a PM/foreman —
      // bounce them out of the PM section to the regular worker sections.
      navigate("/worker-portal/jobs");
    }
  }, [me, isError, navigate, qc]);

  // Don't render PM children until the freshly-fetched `me` confirms PM
  // role. This is the gate that prevents non-PM data exposure if a
  // member somehow lands on a /pm/* URL with a cached identity.
  if (isLoading || !me || (me.role !== "project_manager" && me.role !== "foreman")) {
    return (
      <div className="py-16 flex items-center justify-center text-muted-foreground text-sm">
        {t("common.loading")}
      </div>
    );
  }

  return (
    <div className="max-w-3xl mx-auto">
      <h1
        className="text-2xl sm:text-3xl font-bold font-display text-foreground tracking-tight mb-6"
        data-testid="text-pm-page-title"
      >
        {title}
      </h1>
      {children}
    </div>
  );
}
