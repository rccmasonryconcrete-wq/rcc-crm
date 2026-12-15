import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { useLocation } from "wouter";
import { format } from "date-fns";
import { useToast } from "@/hooks/use-toast";

export type Notification = {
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
export const NOTIFICATIONS_QUERY_KEY = ["notifications"] as const;

async function fetchNotifications(): Promise<Notification[]> {
  const res = await fetch(`${BASE}/api/notifications`, { credentials: "include" });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

export function useNotifications(options?: { enabled?: boolean; poll?: boolean }) {
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const [, setLocation] = useLocation();
  const enabled = options?.enabled ?? true;
  // Only one consumer should drive the refetch interval to avoid duplicate
  // polling when multiple components subscribe (e.g. the global bell + the
  // dashboard inbox card). The bell — which is always mounted — owns polling
  // by default; other consumers should pass `poll: false`.
  const poll = options?.poll ?? true;

  const query = useQuery({
    queryKey: NOTIFICATIONS_QUERY_KEY,
    queryFn: fetchNotifications,
    refetchInterval: enabled && poll ? 60_000 : false,
    refetchOnWindowFocus: true,
    staleTime: 30_000,
    enabled,
  });

  const deleteMutation = useMutation({
    mutationFn: async (id: number) => {
      const res = await fetch(`${BASE}/api/notifications/${id}`, {
        method: "DELETE",
        credentials: "include",
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
    },
    onMutate: async (id: number) => {
      await queryClient.cancelQueries({ queryKey: NOTIFICATIONS_QUERY_KEY });
      const prev = queryClient.getQueryData<Notification[]>(NOTIFICATIONS_QUERY_KEY) ?? [];
      queryClient.setQueryData<Notification[]>(
        NOTIFICATIONS_QUERY_KEY,
        prev.filter((n) => n.id !== id),
      );
      return { prev };
    },
    onError: (_err, _id, ctx) => {
      if (ctx?.prev) queryClient.setQueryData(NOTIFICATIONS_QUERY_KEY, ctx.prev);
      toast({
        title: "Couldn't delete notification",
        description: "Please try again.",
        variant: "destructive",
      });
    },
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey: NOTIFICATIONS_QUERY_KEY });
    },
  });

  const clearAllMutation = useMutation({
    mutationFn: async () => {
      const res = await fetch(`${BASE}/api/notifications`, {
        method: "DELETE",
        credentials: "include",
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
    },
    onMutate: async () => {
      await queryClient.cancelQueries({ queryKey: NOTIFICATIONS_QUERY_KEY });
      const prev = queryClient.getQueryData<Notification[]>(NOTIFICATIONS_QUERY_KEY) ?? [];
      queryClient.setQueryData<Notification[]>(NOTIFICATIONS_QUERY_KEY, []);
      return { prev };
    },
    onError: (_err, _vars, ctx) => {
      if (ctx?.prev) queryClient.setQueryData(NOTIFICATIONS_QUERY_KEY, ctx.prev);
      toast({
        title: "Couldn't clear inbox",
        description: "Please try again.",
        variant: "destructive",
      });
    },
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey: NOTIFICATIONS_QUERY_KEY });
    },
  });

  const markReadMutation = useMutation({
    mutationFn: async (id: number) => {
      const res = await fetch(`${BASE}/api/notifications/${id}/read`, {
        method: "POST",
        credentials: "include",
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
    },
    onMutate: async (id: number) => {
      await queryClient.cancelQueries({ queryKey: NOTIFICATIONS_QUERY_KEY });
      const prev = queryClient.getQueryData<Notification[]>(NOTIFICATIONS_QUERY_KEY) ?? [];
      const nowIso = new Date().toISOString();
      queryClient.setQueryData<Notification[]>(
        NOTIFICATIONS_QUERY_KEY,
        prev.map((n) => (n.id === id && !n.readAt ? { ...n, readAt: nowIso } : n)),
      );
      return { prev };
    },
    onError: (_err, _id, ctx) => {
      if (ctx?.prev) queryClient.setQueryData(NOTIFICATIONS_QUERY_KEY, ctx.prev);
    },
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey: NOTIFICATIONS_QUERY_KEY });
    },
  });

  const markAllReadMutation = useMutation({
    mutationFn: async () => {
      const res = await fetch(`${BASE}/api/notifications/read-all`, {
        method: "POST",
        credentials: "include",
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
    },
    onMutate: async () => {
      await queryClient.cancelQueries({ queryKey: NOTIFICATIONS_QUERY_KEY });
      const prev = queryClient.getQueryData<Notification[]>(NOTIFICATIONS_QUERY_KEY) ?? [];
      const nowIso = new Date().toISOString();
      queryClient.setQueryData<Notification[]>(
        NOTIFICATIONS_QUERY_KEY,
        prev.map((n) => (n.readAt ? n : { ...n, readAt: nowIso })),
      );
      return { prev };
    },
    onError: (_err, _vars, ctx) => {
      if (ctx?.prev) queryClient.setQueryData(NOTIFICATIONS_QUERY_KEY, ctx.prev);
      toast({
        title: "Couldn't update inbox",
        description: "Please try again.",
        variant: "destructive",
      });
    },
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey: NOTIFICATIONS_QUERY_KEY });
    },
  });

  const completeMutation = useMutation({
    mutationFn: async (id: number) => {
      const res = await fetch(`${BASE}/api/notifications/${id}/complete`, {
        method: "POST",
        credentials: "include",
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
    },
    onMutate: async (id: number) => {
      await queryClient.cancelQueries({ queryKey: NOTIFICATIONS_QUERY_KEY });
      const prev = queryClient.getQueryData<Notification[]>(NOTIFICATIONS_QUERY_KEY) ?? [];
      const nowIso = new Date().toISOString();
      queryClient.setQueryData<Notification[]>(
        NOTIFICATIONS_QUERY_KEY,
        prev.map((n) =>
          n.id === id
            ? { ...n, completedAt: nowIso, readAt: n.readAt ?? nowIso }
            : n,
        ),
      );
      return { prev };
    },
    onError: (_err, _id, ctx) => {
      if (ctx?.prev) queryClient.setQueryData(NOTIFICATIONS_QUERY_KEY, ctx.prev);
      toast({
        title: "Couldn't update notification",
        description: "Please try again.",
        variant: "destructive",
      });
    },
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey: NOTIFICATIONS_QUERY_KEY });
    },
  });

  const uncompleteMutation = useMutation({
    mutationFn: async (id: number) => {
      const res = await fetch(`${BASE}/api/notifications/${id}/uncomplete`, {
        method: "POST",
        credentials: "include",
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
    },
    onMutate: async (id: number) => {
      await queryClient.cancelQueries({ queryKey: NOTIFICATIONS_QUERY_KEY });
      const prev = queryClient.getQueryData<Notification[]>(NOTIFICATIONS_QUERY_KEY) ?? [];
      queryClient.setQueryData<Notification[]>(
        NOTIFICATIONS_QUERY_KEY,
        prev.map((n) => (n.id === id ? { ...n, completedAt: null } : n)),
      );
      return { prev };
    },
    onError: (_err, _id, ctx) => {
      if (ctx?.prev) queryClient.setQueryData(NOTIFICATIONS_QUERY_KEY, ctx.prev);
      toast({
        title: "Couldn't update notification",
        description: "Please try again.",
        variant: "destructive",
      });
    },
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey: NOTIFICATIONS_QUERY_KEY });
    },
  });

  const notifications = query.data ?? [];
  const unreadCount = notifications.filter((n) => !n.readAt).length;
  const ambiguousCount = notifications.filter(
    (n) => n.type === "lead_advance_ambiguous" && !n.readAt,
  ).length;
  const hasUnread = unreadCount > 0;

  return {
    notifications,
    isLoading: query.isLoading,
    unreadCount,
    ambiguousCount,
    hasUnread,
    deleteNotification: (id: number) => deleteMutation.mutate(id),
    deletingNotificationId: deleteMutation.isPending
      ? (deleteMutation.variables ?? null)
      : null,
    clearAll: () => clearAllMutation.mutate(),
    clearingAll: clearAllMutation.isPending,
    markRead: (id: number) => markReadMutation.mutate(id),
    markAllRead: () => markAllReadMutation.mutate(),
    markingAllRead: markAllReadMutation.isPending,
    completeNotification: (id: number) => completeMutation.mutate(id),
    uncompleteNotification: (id: number) => uncompleteMutation.mutate(id),
    completingNotificationId: completeMutation.isPending
      ? (completeMutation.variables ?? null)
      : uncompleteMutation.isPending
        ? (uncompleteMutation.variables ?? null)
        : null,
  };
}

export function useOpenNotification() {
  const [, setLocation] = useLocation();
  const { markRead } = useNotifications();
  return (n: Notification) => {
    if (!n.readAt) {
      markRead(n.id);
    }
    if (
      n.type === "lead_advance_ambiguous" &&
      n.relatedType === "estimate" &&
      n.relatedId
    ) {
      // A signed quote matched more than one "new" lead for the same
      // client, so the system couldn't safely guess which project to
      // schedule. Land on the New Leads page filtered to that client so
      // the user can pick the right lead and move it to Scheduled. The
      // estimate id resolves to its client on the Leads page.
      setLocation(`/estimates?quote=${n.relatedId}`);
    } else if (n.relatedType === "estimate" && n.relatedId) {
      setLocation(`/view-quote/${n.relatedId}`);
    } else if (n.relatedType === "invoice" && n.relatedId) {
      setLocation(`/invoices/${n.relatedId}`);
    } else if (n.relatedType === "client" && n.relatedId) {
      // e.g. job_reminder_no_email: the automatic appointment reminder was
      // skipped because the client has no email on file. Land on the Clients
      // page focused on that client so the missing email can be added.
      setLocation(`/clients?clientId=${n.relatedId}`);
    } else if (n.type === "plat_of_survey_uploaded") {
      // Permit-related alerts land on the Awaiting Permit queue: /jobs
      // supports a ?tab=awaiting-permit deep link, so one click drops the
      // user in the permit workflow (upload/approve/submit) instead of the
      // default Scheduled tab. The uploaded document itself lives in the
      // job folder, reachable from the queue's cards.
      setLocation(`/jobs?tab=awaiting-permit`);
    } else if (n.relatedType === "job" && n.relatedId) {
      // Other job-scoped alerts land directly in that job's folder.
      setLocation(`/jobs/${n.relatedId}/folder`);
    } else if (n.relatedType === "marketing_item" && n.relatedId) {
      // Item-scoped marketing alerts (e.g. a prospect replied to a cold
      // email) deep-link to the Marketing page focused on that item — the
      // page scrolls to and highlights the card so the warm lead stands out.
      setLocation(`/marketing?item=${n.relatedId}`);
    } else if (n.relatedType === "marketing_campaign" && n.relatedId) {
      // Campaign-level marketing alerts land on the Marketing page.
      setLocation(`/marketing`);
    } else if (n.relatedType === "lead" && n.relatedId) {
      // lead_superseded notifications used to deep-link into the Lead
      // Pipeline edit dialog. With that page gone, land the user on
      // the New Leads list (/estimates) where the surviving lead is
      // shown.
      setLocation(`/estimates`);
    }
  };
}

export function formatNotificationTime(iso: string): string {
  const then = new Date(iso).getTime();
  const diffMs = Date.now() - then;
  const mins = Math.floor(diffMs / 60_000);
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins} min ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days}d ago`;
  return format(new Date(iso), "MMM d, yyyy");
}
