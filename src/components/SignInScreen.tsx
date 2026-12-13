import { ArrowRight, Layers, Search, ShieldCheck } from 'lucide-react';
import { InlineFeedback } from './InlineFeedback';
import { SkipLink } from './SkipLink';

interface SignInScreenProps {
  onSignIn: () => Promise<void>;
  signingIn: boolean;
  authError: string | null;
}

export function SignInScreen({ onSignIn, signingIn, authError }: SignInScreenProps) {
  return (
    <div className="min-h-screen bg-slate-50 flex flex-col justify-between">
      <SkipLink />
      <header className="w-full max-w-6xl mx-auto px-6 py-6 flex items-center justify-between">
        <span className="text-lg font-bold tracking-tight text-slate-900 whitespace-nowrap shrink-0">
          Switchboard
        </span>
        <button
          type="button"
          onClick={() => void onSignIn()}
          disabled={signingIn}
          className="px-4 py-2 text-sm font-medium text-white bg-slate-900 rounded-lg hover:bg-slate-800 disabled:opacity-60 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
        >
          {signingIn ? 'Signing in...' : 'Sign in with Google'}
        </button>
      </header>

      <main
        id="main-content"
        tabIndex={-1}
        className="w-full max-w-6xl mx-auto px-6 py-12 lg:py-20 focus:outline-none"
      >
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-12 items-center">
          <div className="lg:col-span-7">
            <p className="text-xs font-medium text-blue-700 tracking-wide">
              Unified Agent Operations
            </p>
            <h1 className="mt-3 text-4xl sm:text-5xl font-bold tracking-tight text-slate-950 leading-[1.1]">
              One command bar for every assistant agent you run.
            </h1>
            <p className="mt-5 text-base text-slate-600 leading-relaxed max-w-xl">
              Plug in Grokbot, Muse, Instinct, and your custom specialists into a single dashboard.
              Type any new task into the main bar and get an instant, capacity-aware recommendation
              for which agent should own it.
            </p>

            <div className="mt-8 flex flex-wrap items-center gap-4">
              <button
                type="button"
                onClick={() => void onSignIn()}
                disabled={signingIn}
                className="inline-flex items-center gap-2.5 px-6 py-3 text-sm font-semibold text-white bg-slate-900 rounded-xl hover:bg-slate-800 disabled:opacity-60 transition-colors cursor-pointer"
              >
                <span>{signingIn ? 'Connecting your workspace...' : 'Continue with Google'}</span>
                <ArrowRight className="w-4 h-4" />
              </button>
              <span className="text-xs text-slate-500">
                Cloud-synced roster, availability, and task history
              </span>
            </div>

            <InlineFeedback
              variant="error"
              layout="banner"
              message={authError}
              className="mt-5 p-3.5 text-sm max-w-xl"
            />

            <div className="mt-12 pt-8 border-t border-slate-200 grid grid-cols-1 sm:grid-cols-3 gap-6 max-w-2xl">
              <div>
                <div className="flex items-center gap-2 text-sm font-semibold text-slate-900">
                  <Search className="w-4 h-4 text-blue-600 shrink-0" />
                  <span>Search-First Intake</span>
                </div>
                <p className="mt-1.5 text-xs text-slate-600 leading-relaxed">
                  Type plain-language tasks to evaluate skill fit and live load in seconds.
                </p>
              </div>
              <div>
                <div className="flex items-center gap-2 text-sm font-semibold text-slate-900">
                  <Layers className="w-4 h-4 text-blue-600 shrink-0" />
                  <span>Live Roster Control</span>
                </div>
                <p className="mt-1.5 text-xs text-slate-600 leading-relaxed">
                  Manage availability, concurrency limits, and capabilities in one place.
                </p>
              </div>
              <div>
                <div className="flex items-center gap-2 text-sm font-semibold text-slate-900">
                  <ShieldCheck className="w-4 h-4 text-blue-600 shrink-0" />
                  <span>Private Cloud Sync</span>
                </div>
                <p className="mt-1.5 text-xs text-slate-600 leading-relaxed">
                  Your agents, queues, and routing decisions stay isolated to your account.
                </p>
              </div>
            </div>
          </div>

          <div className="lg:col-span-5">
            <div className="bg-white border border-slate-200 rounded-2xl p-6">
              <div className="pb-4 border-b border-slate-200">
                <p className="text-xs font-medium text-slate-500">Starter Fleet Preview</p>
                <p className="mt-1 text-sm font-semibold text-slate-900">
                  Ready to connect or customize after sign-in
                </p>
              </div>

              <div className="divide-y divide-slate-200">
                {[
                  {
                    name: 'Grokbot',
                    role: 'Research, competitive synthesis, technical briefs',
                    status: 'Available',
                    statusClass: 'text-emerald-700',
                    cap: '0 / 5',
                  },
                  {
                    name: 'Muse',
                    role: 'Creative direction, launch narrative, copywriting',
                    status: 'Available',
                    statusClass: 'text-emerald-700',
                    cap: '0 / 4',
                  },
                  {
                    name: 'Instinct',
                    role: 'Rapid triage, risk calls, high-stakes decisions',
                    status: 'Available',
                    statusClass: 'text-emerald-700',
                    cap: '0 / 6',
                  },
                  {
                    name: 'Forge',
                    role: 'Engineering specs, code review, automation',
                    status: 'Busy',
                    statusClass: 'text-amber-700',
                    cap: '2 / 3',
                  },
                ].map((agent) => (
                  <div key={agent.name} className="py-3.5 flex items-start justify-between gap-4">
                    <div className="min-w-0">
                      <p className="text-sm font-semibold text-slate-900">{agent.name}</p>
                      <p className="text-xs text-slate-600 mt-0.5 truncate">{agent.role}</p>
                    </div>
                    <div className="text-right shrink-0">
                      <p className={`text-xs font-medium ${agent.statusClass}`}>{agent.status}</p>
                      <p className="text-xs font-mono tabular-nums text-slate-500 mt-0.5">
                        {agent.cap}
                      </p>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          </div>
        </div>
      </main>

      <footer className="w-full max-w-6xl mx-auto px-6 py-6 border-t border-slate-200 flex items-center justify-between text-xs text-slate-500">
        <span>Switchboard</span>
        <span>Assistant Agent Command Dashboard</span>
      </footer>
    </div>
  );
}
