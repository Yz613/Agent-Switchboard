import { Suspense, lazy, useEffect, useState } from 'react';
import { SignInScreen } from './components/SignInScreen';
import { clearAllMcpTokens } from './lib/mcpTokens';
import type { CloudflareUser } from './lib/workspaceStore';

const AuthenticatedApp = lazy(() =>
  import('./components/AuthenticatedApp').then((m) => ({ default: m.AuthenticatedApp })),
);

export default function App() {
  const [user, setUser] = useState<CloudflareUser | null>(null);
  const [authReady, setAuthReady] = useState(false);
  const [signingIn, setSigningIn] = useState(false);
  const [authError, setAuthError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    fetch('/api/auth/me', { credentials: 'include' })
      .then((res) => (res.ok ? res.json() : { user: null }))
      .then((data: { user?: CloudflareUser | null }) => {
        if (cancelled) return;
        const nextUser = data.user ?? null;
        if (!nextUser) {
          clearAllMcpTokens();
        }
        setUser(nextUser);
        setAuthReady(true);
      })
      .catch(() => {
        if (cancelled) return;
        clearAllMcpTokens();
        setUser(null);
        setAuthReady(true);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const handleSignIn = async (email: string, displayName?: string) => {
    setSigningIn(true);
    setAuthError(null);
    try {
      const res = await fetch('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ email, displayName }),
      });
      const data = (await res.json()) as { user?: CloudflareUser; error?: string };
      if (!res.ok || !data.user) {
        throw new Error(data.error || 'Unable to sign in.');
      }
      setUser(data.user);
    } catch (err) {
      setAuthError(err instanceof Error ? err.message : 'Unable to sign in.');
    } finally {
      setSigningIn(false);
    }
  };

  const handleSignOut = async () => {
    clearAllMcpTokens();
    await fetch('/api/auth/logout', { method: 'POST', credentials: 'include' }).catch(() => {});
    setUser(null);
  };

  if (!authReady) {
    return (
      <main id="main-content" className="min-h-screen bg-white flex items-center justify-center">
        <div role="status" className="text-sm text-slate-500">
          Loading Switchboard...
        </div>
      </main>
    );
  }

  if (!user) {
    return <SignInScreen onSignIn={handleSignIn} signingIn={signingIn} authError={authError} />;
  }

  return (
    <Suspense
      fallback={
        <main id="main-content" className="min-h-screen bg-white flex items-center justify-center">
          <div role="status" className="text-sm text-slate-500">
            Loading Switchboard...
          </div>
        </main>
      }
    >
      <AuthenticatedApp key={user.uid} user={user} onSignOut={handleSignOut} />
    </Suspense>
  );
}
