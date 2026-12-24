import React, { useEffect, useState } from 'react';
import { ArrowRight, ShieldCheck, UserCircle2, X } from 'lucide-react';
import {
  RememberedAccount,
  forgetRememberedAccount,
  listRememberedAccounts,
} from '../lib/workspaceStore';

interface SignInScreenProps {
  onSignIn: (email: string, displayName?: string) => Promise<void>;
  signingIn: boolean;
  authError: string | null;
}

export function SignInScreen({ onSignIn, signingIn, authError }: SignInScreenProps) {
  const [email, setEmail] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [remembered, setRemembered] = useState<RememberedAccount[]>([]);

  useEffect(() => {
    setRemembered(listRememberedAccounts());
  }, []);

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!email.trim()) return;
    void onSignIn(email.trim(), displayName.trim() || undefined);
  };

  const handleQuickAccount = (account: RememberedAccount) => {
    if (signingIn) return;
    setEmail(account.email);
    setDisplayName(account.displayName);
    void onSignIn(account.email, account.displayName);
  };

  const handleRemoveRemembered = (e: React.MouseEvent, targetEmail: string) => {
    e.stopPropagation();
    forgetRememberedAccount(targetEmail);
    setRemembered(listRememberedAccounts());
  };

  return (
    <div className="min-h-screen bg-slate-50 flex flex-col justify-center px-6 py-12">
      <div className="w-full max-w-md mx-auto">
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

        {remembered.length > 0 && (
          <div className="mt-6 bg-white border border-slate-200 rounded-2xl p-4 shadow-xs space-y-2">
            <p className="text-[11px] font-semibold uppercase tracking-wider text-slate-500 px-1">
              Recent accounts on this device
            </p>
            <div className="space-y-1.5">
              {remembered.map((account) => (
                <div
                  key={account.uid}
                  className="flex items-center justify-between gap-2 rounded-xl border border-slate-200 hover:border-slate-400 transition-colors"
                >
                  <button
                    type="button"
                    disabled={signingIn}
                    onClick={() => handleQuickAccount(account)}
                    className="flex-1 flex items-center gap-2.5 px-3 py-2 text-left min-w-0 cursor-pointer disabled:opacity-50"
                  >
                    <UserCircle2 className="w-5 h-5 text-slate-500 shrink-0" />
                    <div className="min-w-0">
                      <p className="text-xs font-semibold text-slate-900 truncate">
                        {account.displayName}
                      </p>
                      <p className="text-[11px] text-slate-500 truncate">{account.email}</p>
                    </div>
                  </button>
                  <button
                    type="button"
                    aria-label={`Forget ${account.email}`}
                    onClick={(e) => handleRemoveRemembered(e, account.email)}
                    className="p-2 mr-1 text-slate-400 hover:text-slate-700 cursor-pointer"
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                </div>
              ))}
            </div>
          </div>
        )}

        <form
          onSubmit={handleSubmit}
          className="mt-6 bg-white border border-slate-200 rounded-2xl p-6 sm:p-8 shadow-xs space-y-4"
        >
          <div>
            <label htmlFor="cf-email" className="block text-xs font-semibold text-slate-700 mb-1.5">
              Email address
            </label>
            <input
              id="cf-email"
              name="email"
              type="email"
              required
              autoFocus={remembered.length === 0}
              autoComplete="email"
              autoCorrect="off"
              autoCapitalize="none"
              spellCheck={false}
              enterKeyHint="next"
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
              name="name"
              type="text"
              autoComplete="name"
              enterKeyHint="done"
              maxLength={100}
              value={displayName}
              onChange={(e) => setDisplayName(e.target.value)}
              placeholder="Your name"
              className="w-full h-11 px-3.5 text-sm text-slate-900 bg-slate-50 border border-slate-300 rounded-xl focus:outline-none focus:bg-white focus:border-blue-600 focus:ring-4 focus:ring-blue-600/10"
            />
          </div>

          {authError && (
            <div
              role="alert"
              className="p-3 rounded-xl bg-red-50 border border-red-200 text-xs text-red-800"
            >
              {authError}
            </div>
          )}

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
      </div>
    </div>
  );
}
