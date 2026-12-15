import { createContext, useContext, useState, useEffect, useCallback, type ReactNode } from "react";
import { useAuth } from "@workspace/replit-auth-web";

type PortalChoice = "admin" | "employee" | "setup" | null;

interface AuthContextValue {
  isLoading: boolean;
  hasSession: boolean;
  pinVerified: boolean;
  verifiedPortal: string | null;
  companyName: string | null;
  companyId: number | null;
  portalChoice: PortalChoice;
  setPortalChoice: (choice: PortalChoice) => void;
  refreshPinStatus: () => Promise<void>;
  logout: () => void;
}

const AuthContext = createContext<AuthContextValue | null>(null);

const BASE = import.meta.env.BASE_URL.replace(/\/$/, "");

export function AuthProvider({ children }: { children: ReactNode }) {
  const auth = useAuth();
  const [pinVerified, setPinVerified] = useState(false);
  const [verifiedPortal, setVerifiedPortal] = useState<string | null>(null);
  const [companyName, setCompanyName] = useState<string | null>(null);
  const [companyId, setCompanyId] = useState<number | null>(null);
  const [checkingPin, setCheckingPin] = useState(true);
  const [portalChoice, setPortalChoiceState] = useState<PortalChoice>(() => {
    const stored = sessionStorage.getItem("portalChoice");
    if (stored === "apply") {
      sessionStorage.removeItem("portalChoice");
      return null;
    }
    if (stored === "admin" || stored === "employee" || stored === "setup") {
      return stored;
    }
    return null;
  });

  const setPortalChoice = useCallback((choice: PortalChoice) => {
    setPortalChoiceState(choice);
    if (choice) {
      sessionStorage.setItem("portalChoice", choice);
    } else {
      sessionStorage.removeItem("portalChoice");
    }
  }, []);

  const wrappedLogout = useCallback(async () => {
    sessionStorage.removeItem("portalChoice");
    setPinVerified(false);
    setVerifiedPortal(null);
    setCompanyName(null);
    setCompanyId(null);
    setPortalChoiceState(null);
    await auth.logout();
  }, [auth]);

  const refreshPinStatus = useCallback(async () => {
    try {
      const res = await fetch(`${BASE}/api/auth/user`, { credentials: "include" });
      if (res.ok) {
        const data = await res.json() as { user?: { pinVerified?: boolean; verifiedPortal?: string | null; companyName?: string | null; companyId?: number | null } | null };
        setPinVerified(data.user?.pinVerified ?? false);
        setVerifiedPortal(data.user?.verifiedPortal ?? null);
        setCompanyName(data.user?.companyName ?? null);
        setCompanyId(data.user?.companyId ?? null);
      }
    } catch {
      setPinVerified(false);
      setVerifiedPortal(null);
      setCompanyName(null);
      setCompanyId(null);
    }
  }, []);

  useEffect(() => {
    if (!auth.hasSession) {
      setPinVerified(false);
      setVerifiedPortal(null);
      setCheckingPin(false);
      return;
    }

    const checkPinStatus = async () => {
      await refreshPinStatus();
      setCheckingPin(false);
    };

    checkPinStatus();
  }, [auth.hasSession, refreshPinStatus]);

  return (
    <AuthContext.Provider value={{
      logout: wrappedLogout,
      pinVerified,
      verifiedPortal,
      companyName,
      companyId,
      portalChoice,
      setPortalChoice,
      refreshPinStatus,
      hasSession: auth.hasSession,
      isLoading: auth.isLoading || checkingPin,
    }}>
      {children}
    </AuthContext.Provider>
  );
}

export function useAuthContext(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error("useAuthContext must be used within AuthProvider");
  return ctx;
}
