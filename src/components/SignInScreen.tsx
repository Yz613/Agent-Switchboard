import React, { useState } from 'react';
import { ArrowRight, ShieldCheck } from 'lucide-react';
import { InlineFeedback } from './InlineFeedback';
import { SkipLink } from './SkipLink';

interface SignInScreenProps {
  onSignIn: (email: string, displayName?: string) => Promise<void>;
  signingIn: boolean;
  authError: string | null;
}

export function SignInScreen({ onSignIn, signingIn, authError }: SignInScreenProps) {
  const [email, setEmail] = useState('');
  const [displayName, setDisplayName] = useState('');

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!email.trim()) return;
    void onSignIn(email.trim(), displayName.trim() || undefined);
  };

  return (
    <div className="min-h-screen bg-slate-50 flex flex-col justify-center px-6 py-12">
      <SkipLink />
      <main id="main-content" tabIndex={-1} className="w-full max-w-md mx-auto focus:outline-none">
        <div className="text-center">
          <div className="inline-flex items-center gap-2 px-3 py-1 rounded-full bg-orange-50 border border-orange-200 text-orange-700 text-xs font-semibold mb-4">
            <ShieldCheck className="w-3.5 h-3.5" />
            <span>Cloudflare Worker Auth</span>
          </div>
          <h1 className="text-3xl font-bold tracking-tight text-slate-950">Switchboard</h1>
          <p className="mt-2 text-sm text-slate-600">
            Sign in with your email to open your agent router and live run workspace.
          </p>
        </div>

        <form
          onSubmit={handleSubmit}
          className="mt-8 bg-white border border-slate-200 rounded-2xl p-6 sm:p-8 shadow-xs space-y-4"
        >
          <div>
            <label htmlFor="cf-email" className="block text-xs font-semibold text-slate-700 mb-1.5">
              Email address
            </label>
            <input
              id="cf-email"
              type="email"
              required
              autoFocus
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder="you@domain.com"
              className="w-full h-11 px-3.5 text-sm text-slate-900 bg-slate-50 border border-slate-300 rounded-xl focus:outline-none focus:bg-white focus:border-blue-600 focus:ring-4 focus:ring-blue-600/10"
            />
          </div>

          <div>
            <label htmlFor="cf-name" className="block text-xs font-semibold text-slate-700 mb-1.5">
              Display name <span className="font-normal text-slate-400">(optional)</span>
            </label>
            <input
              id="cf-name"
              type="text"
              value={displayName}
              onChange={(e) => setDisplayName(e.target.value)}
              placeholder="Your name"
              className="w-full h-11 px-3.5 text-sm text-slate-900 bg-slate-50 border border-slate-300 rounded-xl focus:outline-none focus:bg-white focus:border-blue-600 focus:ring-4 focus:ring-blue-600/10"
            />
          </div>

          <InlineFeedback
            variant="error"
            layout="banner"
            message={authError}
            className="rounded-xl"
          />

          <button
            type="submit"
            disabled={signingIn || !email.trim()}
            className="w-full h-11 inline-flex items-center justify-center gap-2 text-sm font-semibold text-white bg-slate-900 hover:bg-slate-800 disabled:opacity-50 rounded-xl transition-colors cursor-pointer"
          >
            <span>{signingIn ? 'Signing in...' : 'Continue to Switchboard'}</span>
            {!signingIn && <ArrowRight className="w-4 h-4" />}
          </button>

          <p className="text-[11px] text-slate-400 text-center leading-relaxed">
            Secured via Cloudflare Worker session cookie. If Cloudflare Access is enabled on this
            domain, you are signed in automatically.
          </p>
        </form>
      </main>
    </div>
  );
}
