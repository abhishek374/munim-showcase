import { type ReactNode } from 'react';
import { Redirect } from 'wouter';
import { useAuth } from '@/features/auth/context/AuthContext';

interface Props {
  children: ReactNode;
}

/**
 * Wraps protected routes. Redirects unauthenticated users to /login.
 * Shows nothing while the session is still loading to avoid flicker.
 */
export function ProtectedRoute({ children }: Props) {
  const { user, isLoading, sessionError, retrySession } = useAuth();

  if (isLoading) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-background">
        <div className="text-sm text-muted-foreground">Loading…</div>
      </div>
    );
  }

  if (sessionError) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-background px-6">
        <div className="w-full max-w-sm rounded-xl border border-border bg-card p-6 text-center shadow-sm">
          <h1 className="text-base font-semibold text-foreground">Munim is temporarily unavailable</h1>
          <p className="mt-2 text-sm text-muted-foreground">{sessionError}</p>
          <button
            type="button"
            onClick={() => void retrySession()}
            className="mt-5 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:bg-primary/90"
          >
            Try again
          </button>
        </div>
      </div>
    );
  }

  if (!user) {
    return <Redirect to="/login" />;
  }

  return <>{children}</>;
}
