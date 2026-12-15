import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { useToast } from "@/hooks/use-toast";
import { useT } from "@/lib/i18n";

// Worker-portal flavour of use-notifications. The admin hook talks to the
// session-cookie /api/notifications endpoints; workers authenticate with a
// bearer token against /api/worker-portal/notifications instead, and their
// feed only ever contains rows targeted at them (worker_id = their id).
// Deliberately read-only plus read/read-all — workers can't delete or
// complete notifications; those are office-side actions.
export type WorkerNotification = {
  id: number;
  type: string;
  title: string;
  message: string | null;
  relatedType: string | null;
  relatedId: number | null;
  createdAt: string;
  readAt: string | null;
  completedAt: string | null;
};

const BASE = import.meta.env.BASE_URL.replace(/\/$/, "");
export const WORKER_NOTIFICATIONS_QUERY_KEY = ["worker-notifications"] as const;

function authHeaders(): HeadersInit {
  const token = localStorage.getItem("workerToken") ?? "";
  return { "Content-Type": "application/json", Authorization: `Bearer ${token}` };
}

async function fetchWorkerNotifications(): Promise<WorkerNotification[]> {
  const res = await fetch(`${BASE}/api/worker-portal/notifications`, {
    headers: authHeaders(),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

export function useWorkerNotifications(options?: { enabled?: boolean; poll?: boolean }) {
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const t = useT();
  const enabled = options?.enabled ?? true;
  // Only one consumer should drive the refetch interval to avoid duplicate
  // polling when multiple components subscribe (the header bell + the
  // Important Tasks page). The bell — mounted on every worker view — owns
  // polling by default; the page passes `poll: false`.
  const poll = options?.poll ?? true;

  const query = useQuery({
    queryKey: WORKER_NOTIFICATIONS_QUERY_KEY,
    queryFn: fetchWorkerNotifications,
    refetchInterval: enabled && poll ? 60_000 : false,
    refetchOnWindowFocus: true,
    staleTime: 30_000,
    enabled,
  });

  const markReadMutation = useMutation({
    mutationFn: async (id: number) => {
      const res = await fetch(`${BASE}/api/worker-portal/notifications/${id}/read`, {
        method: "POST",
        headers: authHeaders(),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
    },
    onMutate: async (id: number) => {
      await queryClient.cancelQueries({ queryKey: WORKER_NOTIFICATIONS_QUERY_KEY });
      const prev =
        queryClient.getQueryData<WorkerNotification[]>(WORKER_NOTIFICATIONS_QUERY_KEY) ?? [];
      const nowIso = new Date().toISOString();
      queryClient.setQueryData<WorkerNotification[]>(
        WORKER_NOTIFICATIONS_QUERY_KEY,
        prev.map((n) => (n.id === id && !n.readAt ? { ...n, readAt: nowIso } : n)),
      );
      return { prev };
    },
    onError: (_err, _id, ctx) => {
      if (ctx?.prev) queryClient.setQueryData(WORKER_NOTIFICATIONS_QUERY_KEY, ctx.prev);
    },
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey: WORKER_NOTIFICATIONS_QUERY_KEY });
    },
  });

  const markAllReadMutation = useMutation({
    mutationFn: async () => {
      const res = await fetch(`${BASE}/api/worker-portal/notifications/read-all`, {
        method: "POST",
        headers: authHeaders(),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
    },
    onMutate: async () => {
      await queryClient.cancelQueries({ queryKey: WORKER_NOTIFICATIONS_QUERY_KEY });
      const prev =
        queryClient.getQueryData<WorkerNotification[]>(WORKER_NOTIFICATIONS_QUERY_KEY) ?? [];
      const nowIso = new Date().toISOString();
      queryClient.setQueryData<WorkerNotification[]>(
        WORKER_NOTIFICATIONS_QUERY_KEY,
        prev.map((n) => (n.readAt ? n : { ...n, readAt: nowIso })),
      );
      return { prev };
    },
    onError: (_err, _vars, ctx) => {
      if (ctx?.prev) queryClient.setQueryData(WORKER_NOTIFICATIONS_QUERY_KEY, ctx.prev);
      toast({
        title: t("wn.markAllReadFailed"),
        variant: "destructive",
      });
    },
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey: WORKER_NOTIFICATIONS_QUERY_KEY });
    },
  });

  const notifications = query.data ?? [];
  const unreadCount = notifications.filter((n) => !n.readAt).length;

  return {
    notifications,
    isLoading: query.isLoading,
    isError: query.isError,
    unreadCount,
    hasUnread: unreadCount > 0,
    markRead: (id: number) => markReadMutation.mutate(id),
    markAllRead: () => markAllReadMutation.mutate(),
    markingAllRead: markAllReadMutation.isPending,
  };
}
