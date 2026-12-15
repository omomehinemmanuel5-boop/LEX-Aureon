'use client';

import { useState } from 'react';
import { useAuth } from '@/app/context/AuthContext';

export default function AuthModal({ onClose }: { onClose: () => void }) {
  const [tab, setTab] = useState<'login' | 'register'>('login');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [workspace, setWorkspace] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [loading, setLoading] = useState(false);
  const { login, register } = useAuth();

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    setError('');
    setNotice('');
    setLoading(true);
    try {
      if (tab === 'login') {
        await login(email, password);
        onClose();
      } else {
        setNotice(await register(email, password, workspace));
      }
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Something went wrong. Please try again.');
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center overflow-y-auto bg-[#05060a]/80 p-4 backdrop-blur-md" onMouseDown={event => { if (event.target === event.currentTarget) onClose(); }}>
      <section role="dialog" aria-modal="true" aria-labelledby="lex-auth-title" className="my-auto w-full max-w-md overflow-hidden rounded-3xl border border-[#c9a84c]/20 bg-[#11131b] shadow-[0_28px_90px_rgba(0,0,0,0.6)]">
        <div className="border-b border-white/[0.07] bg-[radial-gradient(ellipse_at_top_right,rgba(201,168,76,0.12),transparent_60%)] px-6 pb-5 pt-6">
          <div className="flex items-start justify-between gap-4">
            <div>
              <div className="mb-3 inline-flex h-9 w-9 items-center justify-center rounded-xl border border-[#c9a84c]/30 bg-[#c9a84c]/10 font-semibold text-[#e8c96d]">L</div>
              <h2 id="lex-auth-title" className="text-xl font-semibold text-white">{tab === 'login' ? 'Welcome back' : 'Create your Lex workspace'}</h2>
              <p className="mt-1 text-sm leading-5 text-slate-400">{tab === 'login' ? 'Sign in to manage your tenant and API credentials.' : 'One account. One private tenant. A single place to manage your Lex integrations.'}</p>
            </div>
            <button type="button" onClick={onClose} aria-label="Close" className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full border border-white/10 text-lg text-slate-400 transition hover:border-white/20 hover:text-white">×</button>
          </div>
          <div className="mt-5 grid grid-cols-2 rounded-xl border border-white/10 bg-[#090b11] p-1">
            {(['login', 'register'] as const).map(value => (
              <button key={value} type="button" onClick={() => { setTab(value); setError(''); setNotice(''); }} className={'rounded-lg px-3 py-2 text-sm font-medium transition ' + (tab === value ? 'bg-[#d7b45a] text-[#17140c] shadow-sm' : 'text-slate-400 hover:text-white')}>
                {value === 'login' ? 'Sign in' : 'Create account'}
              </button>
            ))}
          </div>
        </div>

        <form onSubmit={handleSubmit} className="space-y-4 px-6 py-6">
          <label className="block">
            <span className="mb-2 block text-xs font-medium text-slate-400">Email address</span>
            <input type="email" autoComplete="email" required value={email} onChange={event => setEmail(event.target.value)} className="min-h-11 w-full rounded-xl border border-white/10 bg-[#090b11] px-4 py-3 text-base text-white outline-none transition placeholder:text-slate-600 focus:border-[#c9a84c]/60 focus:ring-2 focus:ring-[#c9a84c]/10" placeholder="you@example.com" />
          </label>
          <label className="block">
            <span className="mb-2 block text-xs font-medium text-slate-400">Password{tab === 'register' ? ' · at least 10 characters' : ''}</span>
            <input type="password" autoComplete={tab === 'register' ? 'new-password' : 'current-password'} required minLength={tab === 'register' ? 10 : 1} maxLength={256} value={password} onChange={event => setPassword(event.target.value)} className="min-h-11 w-full rounded-xl border border-white/10 bg-[#090b11] px-4 py-3 text-base text-white outline-none transition placeholder:text-slate-600 focus:border-[#c9a84c]/60 focus:ring-2 focus:ring-[#c9a84c]/10" placeholder="Enter your password" />
          </label>
          {tab === 'register' && <label className="block">
            <span className="mb-2 block text-xs font-medium text-slate-400">Workspace name</span>
            <input type="text" autoComplete="organization" required minLength={2} maxLength={120} value={workspace} onChange={event => setWorkspace(event.target.value)} className="min-h-11 w-full rounded-xl border border-white/10 bg-[#090b11] px-4 py-3 text-base text-white outline-none transition placeholder:text-slate-600 focus:border-[#c9a84c]/60 focus:ring-2 focus:ring-[#c9a84c]/10" placeholder="e.g. Acme Research" />
            <span className="mt-1.5 block text-xs leading-5 text-slate-500">This names your private Lex workspace. You can use your own name if you are an individual developer.</span>
          </label>}

          {error && <div role="alert" className="rounded-xl border border-red-400/20 bg-red-400/[0.07] px-4 py-3 text-sm text-red-200">{error}</div>}
          {notice && <div role="status" className="rounded-xl border border-emerald-400/20 bg-emerald-400/[0.07] px-4 py-3 text-sm leading-5 text-emerald-200">{notice}<p className="mt-2 text-xs text-emerald-100/60">After verifying your email, you will be returned to the API key workspace.</p></div>}

          <div className="flex gap-3 pt-1">
            <button type="button" onClick={onClose} className="min-h-11 flex-1 rounded-xl border border-white/10 px-4 py-3 text-sm font-medium text-slate-300 transition hover:border-white/20 hover:text-white">Cancel</button>
            <button type="submit" disabled={loading} className="min-h-11 flex-1 rounded-xl bg-[#d7b45a] px-4 py-3 text-sm font-semibold text-[#17140c] transition hover:bg-[#e8c96d] disabled:cursor-wait disabled:opacity-50">{loading ? 'Please wait…' : tab === 'login' ? 'Sign in' : 'Create workspace'}</button>
          </div>
          {tab === 'register' && <p className="text-center text-[11px] leading-5 text-slate-500">Email verification is required before you can sign in or generate credentials.</p>}
        </form>
      </section>
    </div>
  );
}
