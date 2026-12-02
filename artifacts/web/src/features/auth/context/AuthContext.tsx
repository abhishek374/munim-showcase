import {
  createContext,
  useContext,
  useState,
  useEffect,
  useRef,
  useCallback,
  type ReactNode,
} from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { getGetBrandQueryKey, type BrandResponse } from '@workspace/api-client-react';
import { tabThread } from '@/features/ask/api';
import {
  SESSION_EXPIRED_EVENT,
  clearSignInAgain,
  controlPlaneSignOut,
  installSessionExpiryWatch,
  leaveTo,
  maskEmail,
  rememberSignInAgain,
} from '@/features/auth/session-expiry';

export interface AuthUser {
  id: string;
  email: string;
  /** May administer the brand being viewed: a super admin, or that brand's own admin. */
  isAdmin: boolean;
  /** Deployment-wide admin (demo + every brand) — sees the brand switcher. */
  isSuperAdmin?: boolean;
  /** The role d2c sign-in sent for the user's brand ("admin" | "viewer"), or null. */
  brandRole?: string | null;
  /** The brand a super admin is acting in, or null for their own. */
  actingBrandId?: string | null;
  /** A visitor-demo guest's visit (GET /api/demo/enter) — absent for every real user. */
  guest?: {
    expiresAt: string;
    askEnabled: boolean;
    questionsPerDay: number;
    questionsLeft?: number | null;
    contactUrl: string;
  };
}

interface AuthContextValue {
  user: AuthUser | null;
  isLoading: boolean;
  sessionError: string | null;
  login: (email: string, password: string) => Promise<void>;
  logout: () => Promise<void>;
  retrySession: () => Promise<void>;
}

const AuthContext = createContext<AuthContextValue | null>(null);

const BASE = import.meta.env.BASE_URL.replace(/\/$/, '');

class AuthApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'AuthApiError';
  }
}

async function apiFetch(path: string, options?: RequestInit) {
  const res = await fetch(`${BASE}${path}`, {
    ...options,
    credentials: 'include',
    headers: {
      'Content-Type': 'application/json',
      ...(options?.headers ?? {}),
    },
  });

  if (!res.ok) {
    let msg = `HTTP ${res.status}`;
    try {
      const body = await res.json();
      if (body?.error) msg = body.error;
    } catch {}
    throw new AuthApiError(res.status, msg);
  }

  if (res.status === 204) return null;
  return res.json();
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const queryClient = useQueryClient();
  const [user, setUser] = useState<AuthUser | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [sessionError, setSessionError] = useState<string | null>(null);
  const userRef = useRef<AuthUser | null>(null);
  userRef.current = user;

  // Login/logout are identity boundaries — nothing scoped to the previous
  // account should survive them in this tab. Two things do by default:
  // tabThread (sessionStorage, outlives a client-side login transition) and
  // the app-lifetime React Query cache (conversationKey isn't userId-scoped,
  // so a fresh session can render from a stale cross-user cache entry before
  // refetchOnMount replaces it). Found via a 1-Sep session-bleed report:
  // logging in as a different user showed the previous user's Ask thread.
  const clearCrossUserState = useCallback(() => {
    tabThread.set(null);
    queryClient.clear();
  }, [queryClient]);

  const retrySession = useCallback(async () => {
    setIsLoading(true);
    setSessionError(null);
    try {
      const data = await apiFetch('/api/auth/me');
      setUser(data);
      clearSignInAgain();
    } catch (error) {
      setUser(null);
      if (error instanceof AuthApiError && error.status === 503) {
        setSessionError(error.message);
      }
    } finally {
      setIsLoading(false);
    }
  }, []);

  // Check current session on mount.
  useEffect(() => {
    void retrySession();
  }, [retrySession]);

  // The session ended while the tab was open (any /api call answered 401):
  // sign the tab out so ProtectedRoute sends the person to /login, instead of
  // every card printing "401 … Authentication required". A visitor-demo guest
  // is left to GuestChrome, which has its own "your visit has ended" screen.
  useEffect(() => {
    installSessionExpiryWatch();
    const onExpired = () => {
      const current = userRef.current;
      if (!current || current.guest) return;
      userRef.current = null;
      // A d2c user has no Munim password: /login points them back to d2c's
      // "Open your board". The brand reply is the only place that says so,
      // and it is gone once signed out, so keep it now.
      const brand = queryClient.getQueryData<BrandResponse>(getGetBrandQueryKey());
      // Only the masked email is kept ("Continue as abhi…@gmail.com"): the record sits in
      // this browser's storage, so the full address never does.
      rememberSignInAgain({
        controlPlaneUrl: brand?.brand ? (brand.controlPlaneUrl ?? null) : null,
        maskedEmail: maskEmail(current.email),
      });
      setUser(null);
      clearCrossUserState();
    };
    window.addEventListener(SESSION_EXPIRED_EVENT, onExpired);
    return () => window.removeEventListener(SESSION_EXPIRED_EVENT, onExpired);
  }, [queryClient, clearCrossUserState]);

  const login = useCallback(async (email: string, password: string) => {
    clearCrossUserState();
    const data = await apiFetch('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ email, password }),
    });
    setUser(data);
    setSessionError(null);
    clearSignInAgain();
  }, [clearCrossUserState]);

  // A sign-out the person chose (never expiry, above). A d2c user is also signed out of
  // Munim Intelligence in this browser: otherwise "Open your board" there would sign them
  // straight back in. The board ends its own session first, then the browser goes to d2c's
  // sign-out, which returns it to this board's /login.
  const logout = useCallback(async () => {
    const brand = queryClient.getQueryData<BrandResponse>(getGetBrandQueryKey());
    const controlPlane = brand?.brand ? (brand.controlPlaneUrl ?? null) : null;
    await apiFetch('/api/auth/logout', { method: 'POST' });
    clearSignInAgain();
    setUser(null);
    clearCrossUserState();
    if (controlPlane) leaveTo(controlPlaneSignOut(controlPlane, `${window.location.origin}${BASE}/login`));
  }, [queryClient, clearCrossUserState]);

  return (
    <AuthContext.Provider value={{ user, isLoading, sessionError, login, logout, retrySession }}>
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used within AuthProvider');
  return ctx;
}

/**
 * The signed-in user's id, or null — without throwing outside AuthProvider.
 * For leaf components that only key a per-person preference (table sort on a
 * board tile) and are unit-tested without the provider.
 */
export function useAuthUserId(): string | null {
  return useContext(AuthContext)?.user?.id ?? null;
}
