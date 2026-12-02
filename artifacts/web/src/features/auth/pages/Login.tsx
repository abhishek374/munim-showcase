import { useState, type FormEvent } from 'react';
import { useLocation } from 'wouter';
import { useAuth } from '@/features/auth/context/AuthContext';
import { MunimGlyph } from '@/components/MunimGlyph';
import { controlPlaneHome, readSignInAgain } from '@/features/auth/session-expiry';

// The way in for people who sign in on Munim Intelligence (d2c), with Google, and have no
// password here: Munim is the installed app (20-Nov), so its sign-in page must lead there.
// GET /api/auth/control-plane-signout ends any session (there is none on this page) and
// redirects only to the configured d2c /signin, which goes on to the board; with no d2c
// configured it comes back to /login.
const CONTROL_PLANE_SIGNIN = '/api/auth/control-plane-signout';

export default function Login() {
  const { login, sessionError } = useAuth();
  const [, setLocation] = useLocation();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [isSubmitting, setIsSubmitting] = useState(false);
  // Set when this tab's session ended while it was open (session-expiry.ts).
  const [signInAgain] = useState(readSignInAgain);

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    setError('');
    setIsSubmitting(true);

    try {
      await login(email, password);
      setLocation('/');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Something went wrong');
    } finally {
      setIsSubmitting(false);
    }
  }

  return (
    <div className="min-h-screen flex items-center justify-center bg-background">
      <div className="w-full max-w-sm space-y-8 px-6">
        {/* Logo / Brand */}
        <div className="text-center space-y-1">
          <h1 className="flex items-center justify-center gap-2 text-2xl font-bold tracking-tight text-foreground">
            <MunimGlyph size={26} className="text-primary" />
            <span>Munim</span>
          </h1>
          <p className="text-sm text-muted-foreground">
            The shop accountant who knows every rupee, now for all your stores.
          </p>
        </div>

        {signInAgain && (
          <div role="status" className="rounded-xl border border-border bg-card p-4 text-sm space-y-3">
            <p className="text-foreground">You were signed out. Sign in again to keep using your board.</p>
            {signInAgain.controlPlaneUrl && (
              <a
                href={controlPlaneHome(signInAgain.controlPlaneUrl)}
                className="block w-full rounded-md bg-primary px-4 py-2 text-center text-sm font-medium text-primary-foreground hover:bg-primary/90"
              >
                {signInAgain.maskedEmail
                  ? `Continue as ${signInAgain.maskedEmail}`
                  : 'Open your board from Munim Intelligence'}
              </a>
            )}
          </div>
        )}

        {/* Signed in with Google on Munim Intelligence: no password here. Hidden when the
            "signed out" box above already offers the same way back. */}
        {!(signInAgain && signInAgain.controlPlaneUrl) && (
          <a
            href={CONTROL_PLANE_SIGNIN}
            className="block w-full rounded-md bg-primary px-4 py-2.5 text-center text-sm font-medium text-primary-foreground hover:bg-primary/90"
          >
            Sign in with Munim Intelligence
          </a>
        )}

        {/* Card */}
        <div className="rounded-xl border border-border bg-card p-6 shadow-sm space-y-5">
          <h2 className="text-base font-semibold text-foreground">Or sign in with a Munim password</h2>

          <form onSubmit={handleSubmit} className="space-y-4">
            <div className="space-y-1">
              <label htmlFor="email" className="text-xs font-medium text-muted-foreground uppercase tracking-wide">
                Email
              </label>
              <input
                id="email"
                name="email"
                type="email"
                autoComplete="email"
                required
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                className="w-full rounded-md border border-border bg-background px-3 py-2 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-ring"
                placeholder="you@example.com"
              />
            </div>

            <div className="space-y-1">
              <label htmlFor="password" className="text-xs font-medium text-muted-foreground uppercase tracking-wide">
                Password
              </label>
              <input
                id="password"
                name="password"
                type="password"
                autoComplete="current-password"
                required
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                className="w-full rounded-md border border-border bg-background px-3 py-2 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-ring"
                placeholder="••••••••"
              />
            </div>

            {(sessionError || error) && (
              <p className="text-xs text-destructive bg-destructive/10 rounded-md px-3 py-2">
                {error || sessionError}
              </p>
            )}

            <button
              type="submit"
              disabled={isSubmitting}
              className="w-full rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
            >
              {isSubmitting ? 'Signing in…' : 'Sign in'}
            </button>
          </form>

          <p className="text-center text-xs text-muted-foreground">
            Need an account? Ask an admin to set one up for you.
          </p>
        </div>
      </div>
    </div>
  );
}
