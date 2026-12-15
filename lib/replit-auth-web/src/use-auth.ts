import { useState, useEffect, useCallback } from "react";

interface AuthState {
  isLoading: boolean;
  hasSession: boolean;
  logout: () => Promise<void>;
}

export function useAuth(): AuthState {
  const [hasSession, setHasSession] = useState(false);
  const [isLoading, setIsLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;

    async function initSession() {
      try {
        const checkRes = await fetch("/api/auth/user", { credentials: "include" });
        if (checkRes.ok) {
          const data = (await checkRes.json()) as { user: unknown | null };
          if (data.user) {
            if (!cancelled) {
              setHasSession(true);
              setIsLoading(false);
            }
            return;
          }
        }

        const createRes = await fetch("/api/auth/session", {
          method: "POST",
          credentials: "include",
        });
        if (createRes.ok) {
          if (!cancelled) {
            setHasSession(true);
          }
        }
      } catch {
        // ignore
      }
      if (!cancelled) {
        setIsLoading(false);
      }
    }

    initSession();

    return () => {
      cancelled = true;
    };
  }, []);

  const logout = useCallback(async () => {
    try {
      await fetch("/api/auth/logout", {
        method: "POST",
        credentials: "include",
      });
    } catch {
      // ignore
    }
    setHasSession(false);
  }, []);

  return {
    isLoading,
    hasSession,
    logout,
  };
}
