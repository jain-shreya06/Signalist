import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import { authClient } from "./client";

export type AuthUser = {
  id: string;
  name: string;
  email: string;
  emailVerified: boolean;
  image: string | null;
  createdAt: string;
};

export type AuthSession = {
  id: string;
  userId: string;
  expiresAt: string;
  createdAt: string;
  updatedAt: string;
};

type SessionState =
  | { status: "loading" }
  | { status: "authenticated"; user: AuthUser; session: AuthSession }
  | { status: "unauthenticated" }
  | { status: "error" };

type AuthContextValue = {
  state: SessionState;
  refreshSession: () => Promise<SessionState>;
  signOut: () => Promise<void>;
};

const AuthContext = createContext<AuthContextValue | null>(null);
let inFlightSessionRequest: Promise<SessionState> | null = null;

async function requestSession(): Promise<SessionState> {
  try {
    const response = await fetch("/api/auth/session", {
      credentials: "include",
      cache: "no-store",
      headers: { accept: "application/json" },
    });
    if (response.status === 401) return { status: "unauthenticated" };
    if (!response.ok) return { status: "error" };
    const result: unknown = await response.json();
    if (!result || typeof result !== "object") return { status: "error" };
    const value = result as { authenticated?: unknown; user?: AuthUser; session?: AuthSession };
    if (value.authenticated !== true || !value.user || !value.session) return { status: "unauthenticated" };
    return { status: "authenticated", user: value.user, session: value.session };
  } catch {
    return { status: "error" };
  }
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<SessionState>({ status: "loading" });
  const generation = useRef(0);

  const refreshSession = useCallback(async () => {
    const currentGeneration = generation.current;
    inFlightSessionRequest ??= requestSession().finally(() => {
      inFlightSessionRequest = null;
    });
    const nextState = await inFlightSessionRequest;
    if (generation.current === currentGeneration) setState(nextState);
    return nextState;
  }, []);

  useEffect(() => {
    void refreshSession();
  }, [refreshSession]);

  const signOut = useCallback(async () => {
    const result = await authClient.signOut();
    if (result.error) throw new Error("Sign out failed");
    generation.current += 1;
    setState({ status: "unauthenticated" });
  }, []);

  const value = useMemo(() => ({ state, refreshSession, signOut }), [state, refreshSession, signOut]);
  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth() {
  const context = useContext(AuthContext);
  if (!context) throw new Error("useAuth must be used inside AuthProvider");
  return context;
}
