'use client';

import { useCallback, useEffect, useState } from 'react';
import { useAuth } from '@/app/context/AuthContext';
import AuthModal from '@/components/AuthModal';
import Link from 'next/link';
import BitcoinUpgradeModal from '@/components/BitcoinUpgradeModal';

interface KeyRecord {
  id: string; name: string; key_preview: string; plan: string;
  runs_used: number; runs_limit: number; created_at: number;
  last_used_at: number | null; expires_at: number | null;
}
interface KeysResponse {
  tenant_id?: string; workspace_name?: string; keys?: KeyRecord[]; error?: string;
}
interface ObservatoryReceipt {
  receipt_id: string;
  health_band?: string;
  tool_name?: string;
  decision?: string;
  risk_level?: string;
  created_at?: string;
}
interface ObservatorySummary {
  ok: boolean;
  status?: string;
  total?: number;
  today?: number;
  sessions?: number;
  real?: number;
  latest?: ObservatoryReceipt[];
  latest_tool?: ObservatoryReceipt[];
}

const panel = 'keys-panel rounded-2xl border border-white/[0.09] bg-[#11131b] shadow-[0_16px_48px_rgba(0,0,0,0.18)]';

export default function KeysPage() {
  const { user } = useAuth();
  const [showAuth, setShowAuth] = useState(false);
  const [showUpgrade, setShowUpgrade] = useState(false);
  const [name, setName] = useState('');
  const [keys, setKeys] = useState<KeyRecord[]>([]);
  const [tenantId, setTenantId] = useState('');
  const [workspaceName, setWorkspaceName] = useState('');
  const [newKey, setNewKey] = useState('');
  const [loadingKeys, setLoadingKeys] = useState(false);
  const [generating, setGenerating] = useState(false);
  const [fetched, setFetched] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [copied, setCopied] = useState<'key' | 'tenant' | ''>('');
  const [revoking, setRevoking] = useState('');
  const [observatory, setObservatory] = useState<ObservatorySummary | null>(null);

  const refreshKeys = useCallback(async () => {
    setLoadingKeys(true);
    setError('');
    try {
      const response = await fetch('/api/keys', { credentials: 'same-origin', cache: 'no-store' });
      const data = await response.json() as KeysResponse;
      if (!response.ok) throw new Error(data.error || 'Could not load your workspace.');
      setKeys(data.keys ?? []);
      setTenantId(data.tenant_id ?? '');
      setWorkspaceName(data.workspace_name ?? '');
      setFetched(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Network error. Please try again.');
    } finally {
      setLoadingKeys(false);
    }
  }, []);

  useEffect(() => {
    if (user) void refreshKeys();
    else {
      setKeys([]); setTenantId(''); setWorkspaceName(''); setFetched(false); setObservatory(null);
    }
  }, [user, refreshKeys]);

  useEffect(() => {
    if (!user) return;
    let active = true;
    fetch('/api/observatory', { credentials: 'same-origin', cache: 'no-store' })
      .then(response => response.json() as Promise<ObservatorySummary>)
      .then(data => { if (active && data.ok) setObservatory(data); })
      .catch(() => { if (active) setObservatory(null); });
    return () => { active = false; };
  }, [user]);

  // Return to a validated, same-site approval URL after the owner signs in.
  useEffect(() => {
    if (!user) return;
    const returnTo = new URLSearchParams(window.location.search).get('return_to');
    if (returnTo && /^\/approvals\?id=[A-Za-z0-9_-]{22}$/.test(returnTo)) {
      window.location.replace(returnTo);
    }
  }, [user]);

  const generate = async () => {
    setGenerating(true); setError(''); setNotice(''); setNewKey('');
    try {
      const response = await fetch('/api/keys', {
        method: 'POST', credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: name.trim() || 'My API key' }),
      });
      const data = await response.json() as { key?: string; error?: string };
      if (!response.ok || !data.key) throw new Error(data.error || 'Key generation failed.');
      setNewKey(data.key); setName('');
      await refreshKeys();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Network error. Please try again.');
    } finally {
      setGenerating(false);
    }
  };

  const copyText = async (value: string, target: 'key' | 'tenant') => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(target);
      window.setTimeout(() => setCopied(''), 1800);
    } catch {
      setError('Clipboard access was blocked. Select and copy the value manually.');
    }
  };

  const revoke = async (id: string) => {
    if (!window.confirm('Revoke this API key? Any application using it will immediately lose access.')) return;
    setRevoking(id); setError(''); setNotice('');
    try {
      const response = await fetch('/api/keys/revoke', {
        method: 'DELETE', credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id }),
      });
      const data = await response.json().catch(() => ({})) as { error?: string };
      if (!response.ok) throw new Error(data.error || 'Could not revoke this key.');
      setKeys(current => current.filter(key => key.id !== id));
      setNewKey('');
      setNotice('API key revoked.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not revoke this key.');
    } finally {
      setRevoking('');
    }
  };

  const totalRuns = keys.reduce((sum, key) => sum + key.runs_used, 0);
  const hasSovereignAccess = keys.some(key => key.plan === 'sovereign' && (key.expires_at === null || key.expires_at > Date.now()));
  const recentReceipts = [...(observatory?.latest ?? []), ...(observatory?.latest_tool ?? [])]
    .sort((a, b) => new Date(b.created_at ?? 0).getTime() - new Date(a.created_at ?? 0).getTime())
    .slice(0, 5);

  return (
    <main className="keys-console min-h-screen bg-[#090b11] px-4 pb-12 pt-4 text-slate-100 sm:px-6 sm:pb-16 sm:pt-7 lg:px-8">
      <div className="mx-auto max-w-6xl">
        <header className="mb-6 flex flex-col items-start justify-between gap-4 sm:mb-8 sm:flex-row sm:items-center">
          <Link href="/" className="group flex min-w-0 items-center gap-3 text-sm text-slate-300 transition hover:text-white">
            <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-[#c9a84c]/30 bg-[#c9a84c]/10 text-lg font-semibold text-[#e8c96d]">L</span>
            <span><span className="block font-semibold tracking-wide text-white">LEX AUREON</span><span className="block text-xs text-slate-500">Developer console</span></span>
          </Link>
          <Link href="/" className="shrink-0 self-start rounded-full border border-white/10 px-3 py-2.5 text-xs text-slate-400 transition hover:border-white/20 hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#e8c96d] sm:self-auto sm:px-4 sm:text-sm">Back to website ↗</Link>
        </header>

        <section className="relative mb-6 overflow-hidden rounded-3xl border border-[#c9a84c]/20 bg-[radial-gradient(ellipse_at_top_right,rgba(201,168,76,0.13),transparent_48%),linear-gradient(135deg,#171923,#10121a_65%,#11131b)] p-5 sm:mb-7 sm:p-8 lg:p-10">
          <div className="pointer-events-none absolute -right-12 -top-24 h-64 w-64 rounded-full border border-[#c9a84c]/10" />
          <div className="pointer-events-none absolute -right-2 -top-14 h-44 w-44 rounded-full border border-[#c9a84c]/10" />
          <div className="relative max-w-3xl">
            <div className="mb-4 inline-flex items-center gap-2 rounded-full border border-[#c9a84c]/25 bg-[#c9a84c]/10 px-3 py-1.5 text-[11px] font-semibold uppercase tracking-[0.18em] text-[#e8c96d]"><span className="h-1.5 w-1.5 rounded-full bg-emerald-400" /> Lex developer platform</div>
            <h1 className="text-3xl font-semibold tracking-tight text-white sm:text-4xl">Your governance workspace.</h1>
            <p className="mt-3 max-w-2xl text-sm leading-6 text-slate-400 sm:text-base">Create and manage credentials for your applications, agents and integrations. Every key is bound to your Lex workspace.</p>
          </div>
        </section>

        {!user ? (
          <section className={panel + ' mx-auto max-w-2xl p-6 text-center sm:p-10'}>
            <div className="mx-auto mb-5 flex h-14 w-14 items-center justify-center rounded-2xl border border-[#c9a84c]/25 bg-[#c9a84c]/10 text-2xl text-[#e8c96d]">⌘</div>
            <h2 className="text-xl font-semibold text-white">Create your Lex workspace</h2>
            <p className="mx-auto mt-2 max-w-md text-sm leading-6 text-slate-400">Sign in or create an account. Lex provisions your private tenant after email verification; you can then generate an API key from this page.</p>
            <button onClick={() => setShowAuth(true)} className="mt-6 inline-flex min-h-11 items-center justify-center rounded-xl bg-[#d7b45a] px-6 py-3 text-sm font-semibold text-[#17140c] shadow-lg shadow-[#c9a84c]/10 transition hover:bg-[#e8c96d] focus:outline-none focus:ring-2 focus:ring-[#e8c96d] focus:ring-offset-2 focus:ring-offset-[#11131b]">Sign in or create account →</button>
            <p className="mt-4 text-xs text-slate-500">Email verification is required before keys can be created.</p>
          </section>
        ) : (
          <>
            <nav aria-label="Workspace sections" className="sticky top-0 z-20 -mx-4 mb-5 border-y border-white/[0.08] bg-[#090b11]/95 px-4 py-2 backdrop-blur-xl sm:static sm:mx-0 sm:rounded-2xl sm:border sm:bg-[#11131b]/90 sm:px-3">
              <div className="flex gap-2 overflow-x-auto pb-1 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
                {[['overview', 'Overview'], ['api-keys', 'API & keys'], ['governance', 'Governance'], ['billing', 'Plan & billing'], ['settings', 'Settings']].map(([id, label]) => <a key={id} href={'#' + id} className="shrink-0 rounded-xl border border-white/[0.08] px-3 py-2 text-xs font-medium text-slate-300 transition hover:border-[#c9a84c]/40 hover:text-[#e8c96d] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#e8c96d]">{label}</a>)}
              </div>
            </nav>
            <section id="billing" className={panel + ' mb-5 p-5 sm:mb-6 sm:p-6'}>
              <div className="flex flex-col gap-2 sm:flex-row sm:items-end sm:justify-between">
                <div><p className="text-xs font-semibold uppercase tracking-[0.16em] text-[#e8c96d]">Plan &amp; billing</p><h2 className="mt-2 text-xl font-semibold text-white">Choose the workspace allowance that fits your workload.</h2></div>
                <p className="text-xs text-slate-500">Crypto payment · no automatic recurring charge</p>
              </div>
              <div className="mt-5 grid gap-3 md:grid-cols-2">
                <article className="rounded-2xl border border-white/10 bg-white/[0.025] p-5">
                  <div className="flex items-center justify-between gap-3"><h3 className="font-semibold text-white">Explorer</h3><span className="rounded-full border border-white/10 px-2.5 py-1 text-[10px] uppercase tracking-wider text-slate-400">{hasSovereignAccess ? 'Free tier' : 'Current plan'}</span></div>
                  <p className="mt-3 text-3xl font-semibold text-white">$0 <span className="text-xs font-normal text-slate-500">/ always</span></p>
                  <ul className="mt-4 space-y-2 text-sm text-slate-400"><li>✓ Up to 3 API keys per workspace</li><li>✓ 1,000 governed tool runs per key</li><li>✓ Tenant-bound credentials and key revocation</li><li>✓ Core Lex governance and receipts</li></ul>
                </article>
                <article className="rounded-2xl border border-[#c9a84c]/35 bg-[linear-gradient(145deg,rgba(201,168,76,0.10),rgba(201,168,76,0.025))] p-5">
                  <div className="flex items-center justify-between gap-3"><h3 className="font-semibold text-white">Sovereign</h3><span className="rounded-full bg-[#c9a84c]/15 px-2.5 py-1 text-[10px] font-semibold uppercase tracking-wider text-[#e8c96d]">{hasSovereignAccess ? 'Current plan' : 'Upgrade'}</span></div>
                  <p className="mt-3 text-3xl font-semibold text-[#e8c96d]">$29 <span className="text-xs font-normal text-slate-400">/ 30 days</span></p>
                  <ul className="mt-4 space-y-2 text-sm text-slate-300"><li>✓ 10,000 governed tool runs per key</li><li>✓ Tenant-bound Sovereign API credential</li><li>✓ 30-day access term after verification</li><li>✓ Same core governance and evidence model</li></ul>
                  <button onClick={() => setShowUpgrade(true)} className="mt-5 min-h-11 w-full rounded-xl bg-[#d7b45a] px-4 py-3 text-sm font-semibold text-[#17140c] transition hover:bg-[#e8c96d] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#e8c96d]">{hasSovereignAccess ? 'Purchase another 30 days with crypto →' : 'Upgrade with crypto →'}</button>
                </article>
              </div>
              <p className="mt-3 text-xs leading-5 text-slate-500">Sovereign is a one-time crypto payment for a 30-day access period, not a recurring subscription. Paid access is activated only after payment verification and successful key provisioning.</p>
            </section>

            <section className="mb-5 grid min-w-0 gap-4 xl:grid-cols-[minmax(0,1.15fr)_minmax(18rem,0.85fr)] sm:mb-6">
              <div className={panel + ' p-5 sm:p-6'}>
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div><p className="text-xs font-semibold uppercase tracking-[0.16em] text-slate-500">Workspace</p><h2 className="mt-2 text-xl font-semibold text-white">{workspaceName || user.name || 'Your Lex workspace'}</h2><p className="mt-1 text-sm text-slate-400">{user.email}</p></div>
                  <span className="rounded-full border border-emerald-400/20 bg-emerald-400/10 px-3 py-1 text-xs font-medium text-emerald-300">Verified account</span>
                </div>
                <div className="mt-5 border-t border-white/[0.07] pt-4">
                  <div className="mb-2 flex flex-wrap items-center justify-between gap-2"><span className="text-xs font-medium uppercase tracking-wider text-slate-500">Tenant ID</span><span className="text-[11px] text-slate-500">Workspace identifier · not a secret</span></div>
                  <div className="flex min-w-0 items-center gap-2 rounded-xl border border-white/10 bg-black/20 p-3">
                    <code className="min-w-0 flex-1 break-all text-xs text-slate-300 sm:text-sm">{tenantId || 'Loading workspace identity…'}</code>
                    <button disabled={!tenantId} onClick={() => void copyText(tenantId, 'tenant')} className="shrink-0 rounded-lg border border-white/10 px-3 py-2 text-xs font-medium text-slate-300 transition hover:border-[#c9a84c]/40 hover:text-[#e8c96d] disabled:opacity-40">{copied === 'tenant' ? 'Copied' : 'Copy ID'}</button>
                  </div>
                  <p className="mt-2 text-xs leading-5 text-slate-500">Your API key determines the tenant on each request. You do not need to send this ID as an authorization credential.</p>
                </div>
              </div>
              <div className={panel + ' flex flex-col justify-between p-5 sm:p-6'}>
                <div><p className="text-xs font-semibold uppercase tracking-[0.16em] text-slate-500">Key overview</p><div className="mt-4 grid grid-cols-2 gap-3">
                  <div className="rounded-xl border border-white/[0.07] bg-white/[0.025] p-4"><p className="text-2xl font-semibold tabular-nums text-white">{keys.length}<span className="ml-1 text-sm font-normal text-slate-500">/ 3</span></p><p className="mt-1 text-xs text-slate-500">Keys created</p></div>
                  <div className="rounded-xl border border-white/[0.07] bg-white/[0.025] p-4"><p className="text-2xl font-semibold tabular-nums text-white">{totalRuns.toLocaleString()}</p><p className="mt-1 text-xs text-slate-500">Runs used across keys</p></div>
                </div></div>
                <p className="mt-4 text-xs leading-5 text-slate-500">Free workspace allowance: up to 3 API keys, each with its own usage limit.</p>
              </div>
            </section>

            {newKey && <section className="mb-6 rounded-2xl border border-emerald-400/30 bg-emerald-400/[0.07] p-5 sm:p-6" aria-live="polite">
              <div className="flex items-start gap-3"><span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-emerald-400/15 text-lg text-emerald-300">✓</span><div className="min-w-0 flex-1">
                <h2 className="font-semibold text-emerald-200">Your API key is ready</h2><p className="mt-1 text-sm leading-5 text-emerald-100/70">Copy and store this key now. For security, Lex will not display the full value again.</p>
                <div className="mt-4 flex flex-col gap-2 rounded-xl border border-emerald-300/15 bg-[#080d0c]/70 p-3 sm:flex-row sm:items-center"><code className="min-w-0 flex-1 break-all text-xs leading-6 text-emerald-200 sm:text-sm">{newKey}</code><button onClick={() => void copyText(newKey, 'key')} className="min-h-10 shrink-0 rounded-lg bg-emerald-300 px-4 py-2 text-xs font-semibold text-[#062015] transition hover:bg-emerald-200">{copied === 'key' ? 'Copied' : 'Copy API key'}</button></div>
                <button onClick={() => setNewKey('')} className="mt-3 text-xs text-emerald-100/60 underline decoration-emerald-100/30 underline-offset-4 hover:text-emerald-100">I have stored my key — dismiss</button>
              </div></div>
            </section>}

            <section id="api-keys" className={panel + ' mb-6 p-5 sm:p-6'}>
              <div className="flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between"><div><p className="text-xs font-semibold uppercase tracking-[0.16em] text-slate-500">Credentials</p><h2 className="mt-2 text-xl font-semibold text-white">API keys</h2><p className="mt-1 text-sm text-slate-400">Use separate keys for production, development and individual agents.</p></div>
                <button onClick={() => void refreshKeys()} disabled={loadingKeys || generating} className="min-h-10 rounded-xl border border-white/10 px-4 py-2 text-sm font-medium text-slate-300 transition hover:border-white/20 hover:text-white disabled:opacity-50">{loadingKeys ? 'Refreshing…' : '↻ Refresh'}</button>
              </div>
              <div className="mt-5 grid min-w-0 gap-3 sm:grid-cols-[minmax(0,1fr)_auto]">
                <label className="block"><span className="mb-2 block text-xs font-medium text-slate-400">Key label</span><input value={name} onChange={event => setName(event.target.value)} maxLength={64} placeholder="e.g. Production agent" className="min-h-11 w-full rounded-xl border border-white/10 bg-[#090b11] px-4 py-3 text-sm text-white outline-none transition placeholder:text-slate-600 focus:border-[#c9a84c]/60 focus:ring-2 focus:ring-[#c9a84c]/10" /></label>
                <button onClick={() => void generate()} disabled={generating || loadingKeys || keys.length >= 3} className="min-h-11 w-full self-end rounded-xl bg-[#d7b45a] px-5 py-3 text-sm font-semibold text-[#17140c] transition hover:bg-[#e8c96d] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#e8c96d] focus-visible:ring-offset-2 focus-visible:ring-offset-[#11131b] disabled:cursor-not-allowed disabled:opacity-45 sm:w-auto">{generating ? 'Creating key…' : keys.length >= 3 ? 'Key limit reached' : '+ Generate API key'}</button>
              </div>
              <p className="mt-2 text-xs text-slate-500">The full secret is shown once only. You can revoke a key at any time.</p>
            </section>

            {error && <div role="alert" className="mb-4 rounded-xl border border-red-400/20 bg-red-400/[0.07] px-4 py-3 text-sm text-red-200">{error}</div>}
            {notice && <div role="status" className="mb-4 rounded-xl border border-emerald-400/20 bg-emerald-400/[0.06] px-4 py-3 text-sm text-emerald-200">{notice}</div>}

            <section id="credentials" className="mb-8 scroll-mt-24">
              <div className="mb-3 flex items-center justify-between gap-3"><h2 className="text-sm font-semibold text-white">Your credentials</h2><span className="text-xs text-slate-500">{keys.length} active or stored</span></div>
              {loadingKeys && !fetched ? <div className={panel + ' p-8 text-center text-sm text-slate-400'}>Loading your keys…</div> : fetched && keys.length === 0 ? (
                <div className={panel + ' px-5 py-10 text-center'}><div className="mx-auto flex h-12 w-12 items-center justify-center rounded-2xl border border-white/10 bg-white/[0.03] text-xl text-slate-400">⌁</div><h3 className="mt-4 font-semibold text-white">No API keys yet</h3><p className="mx-auto mt-2 max-w-sm text-sm leading-6 text-slate-400">Generate your first key to connect an application or agent to Lex governance.</p></div>
              ) : <div className="space-y-3">{keys.map(key => {
                const usage = key.runs_limit > 0 ? Math.min(100, (key.runs_used / key.runs_limit) * 100) : 0;
                const exhausted = key.runs_used >= key.runs_limit;
                return <article key={key.id} className={panel + ' p-4 sm:p-5'}>
                  <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between"><div className="min-w-0"><div className="flex flex-wrap items-center gap-2"><h3 className="font-semibold text-white">{key.name}</h3><span className={'rounded-full px-2.5 py-1 text-[10px] font-semibold uppercase tracking-wider ' + (exhausted ? 'bg-amber-400/10 text-amber-300' : 'bg-emerald-400/10 text-emerald-300')}>{exhausted ? 'Quota reached' : 'Stored'}</span><span className="rounded-full border border-white/10 px-2.5 py-1 text-[10px] uppercase tracking-wider text-slate-400">{key.plan}</span></div><code className="mt-2 block break-all text-xs text-slate-500">{key.key_preview}</code></div>
                    <button onClick={() => void revoke(key.id)} disabled={revoking === key.id} className="min-h-9 shrink-0 rounded-lg border border-red-400/20 px-3 py-2 text-xs font-medium text-red-300 transition hover:border-red-400/50 hover:bg-red-400/[0.06] disabled:opacity-50">{revoking === key.id ? 'Revoking…' : 'Revoke key'}</button>
                  </div>
                  <div className="mt-4 border-t border-white/[0.07] pt-4"><div className="mb-2 flex items-center justify-between gap-3 text-xs"><span className="text-slate-400">Usage</span><span className="tabular-nums text-slate-300">{key.runs_used.toLocaleString()} / {key.runs_limit.toLocaleString()} runs</span></div><div className="h-2 overflow-hidden rounded-full bg-white/10" role="progressbar" aria-label={`${key.name} usage`} aria-valuemin={0} aria-valuemax={key.runs_limit} aria-valuenow={Math.min(key.runs_used, key.runs_limit)}><div className={'h-full rounded-full transition-all ' + (usage >= 85 ? 'bg-amber-400' : 'bg-[#c9a84c]')} style={{ width: usage + '%' }} /></div>
                    <div className="mt-3 flex flex-wrap gap-x-5 gap-y-1 text-[11px] text-slate-500"><span>Created {new Date(key.created_at * 1000).toLocaleDateString()}</span><span>{key.last_used_at ? 'Last used ' + new Date(key.last_used_at * 1000).toLocaleDateString() : 'Not used yet'}</span>{key.expires_at && <span>Expires {new Date(key.expires_at).toLocaleDateString()}</span>}</div>
                  </div>
                </article>;
              })}</div>}
            </section>


            <section id="governance" className="mb-6 grid min-w-0 scroll-mt-24 gap-4 lg:grid-cols-[1.1fr_0.9fr]">
              <div className={panel + ' p-5 sm:p-6'}>
                <p className="text-xs font-semibold uppercase tracking-[0.16em] text-[#e8c96d]">Governance &amp; evidence</p>
                <h2 className="mt-2 text-xl font-semibold text-white">Governance is enforced at execution time.</h2>
                <p className="mt-2 max-w-2xl text-sm leading-6 text-slate-400">Lex evaluates governed actions before execution and produces a verifiable receipt for governed runs. Use the Observatory to inspect the governance model and public evidence; tenant-specific activity is not fabricated or inferred on this page.</p>
                <div className="mt-5 flex flex-col gap-3 sm:flex-row">
                  <Link href="/observatory" className="inline-flex min-h-11 items-center justify-center rounded-xl border border-[#c9a84c]/30 bg-[#c9a84c]/[0.07] px-4 py-3 text-sm font-medium text-[#e8c96d] transition hover:bg-[#c9a84c]/[0.13]">Open Governance Observatory ↗</Link>
                  <Link href="/api-docs" className="inline-flex min-h-11 items-center justify-center rounded-xl border border-white/10 px-4 py-3 text-sm font-medium text-slate-300 transition hover:border-white/20 hover:text-white">Developer documentation ↗</Link>
                </div>
              </div>
              <div className={panel + ' p-5 sm:p-6'}>
                <p className="text-xs font-semibold uppercase tracking-[0.16em] text-slate-500">Platform-wide observatory metrics</p>
                <div className="mt-4 grid grid-cols-2 gap-2">
                  {[
                    ['Receipts', observatory?.total],
                    ['Today', observatory?.today],
                    ['Sessions · 30d', observatory?.sessions],
                    ['Non-synthetic · 30d', observatory?.real],
                  ].map(([label, value]) => <div key={String(label)} className="rounded-xl border border-white/[0.07] bg-white/[0.025] p-3"><p className="text-xl font-semibold tabular-nums text-white">{typeof value === 'number' ? value.toLocaleString() : '—'}</p><p className="mt-1 text-[11px] text-slate-500">{label}</p></div>)}
                </div>
                <p className="mt-3 text-[11px] leading-5 text-slate-500">These figures aggregate the Lex platform; they are not presented as metrics belonging to your individual tenant.</p>
                <div className="mt-4 border-t border-white/[0.07] pt-4">
                  <div className="mb-3 flex items-center justify-between gap-2"><h3 className="text-xs font-semibold uppercase tracking-wider text-slate-400">Recent public receipts</h3><Link href="/audit" className="text-xs text-[#e8c96d] hover:underline">Audit index ↗</Link></div>
                  {recentReceipts.length ? <div className="space-y-2">{recentReceipts.map(receipt => <Link key={receipt.receipt_id} href={'/audit/' + encodeURIComponent(receipt.receipt_id)} className="flex min-w-0 items-center justify-between gap-3 rounded-lg border border-white/[0.06] bg-black/10 px-3 py-2.5 transition hover:border-[#c9a84c]/30"><span className="min-w-0"><span className="block truncate font-mono text-[11px] text-slate-300">{receipt.receipt_id}</span><span className="mt-1 block text-[10px] text-slate-500">{receipt.tool_name || 'Text governance'} · {receipt.decision || receipt.health_band || 'Recorded'}</span></span><span className="shrink-0 text-[10px] text-slate-500">{receipt.created_at ? new Date(receipt.created_at).toLocaleDateString() : '—'} ↗</span></Link>)}</div> : <p className="text-xs text-slate-500">{observatory ? 'No public receipts are available yet.' : 'Loading observatory data…'}</p>}
                </div>
                <div className="mt-4 border-t border-white/[0.07] pt-4">
                  <p className="text-xs font-semibold uppercase tracking-[0.16em] text-slate-500">Evidence lifecycle</p>
                  <div className="mt-4 space-y-4">
                  <div className="flex gap-3"><span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-emerald-400/10 text-xs text-emerald-300">01</span><div><h3 className="text-sm font-medium text-white">Evaluate</h3><p className="mt-1 text-xs leading-5 text-slate-500">The runtime evaluates the requested action against active governance constraints.</p></div></div>
                  <div className="flex gap-3"><span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-emerald-400/10 text-xs text-emerald-300">02</span><div><h3 className="text-sm font-medium text-white">Decide</h3><p className="mt-1 text-xs leading-5 text-slate-500">The governed result determines whether the action may proceed.</p></div></div>
                  <div className="flex gap-3"><span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-emerald-400/10 text-xs text-emerald-300">03</span><div><h3 className="text-sm font-medium text-white">Record</h3><p className="mt-1 text-xs leading-5 text-slate-500">A receipt can be used to inspect and audit an individual governed run.</p></div></div>
                </div>
                </div>
              </div>
            </section>

            <section id="settings" className={panel + ' mb-8 scroll-mt-24 p-5 sm:p-6'}>
              <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between"><div><p className="text-xs font-semibold uppercase tracking-[0.16em] text-slate-500">Settings</p><h2 className="mt-2 text-xl font-semibold text-white">Workspace identity &amp; security</h2><p className="mt-1 text-sm leading-5 text-slate-400">Account and tenant details currently associated with this workspace.</p></div><span className="w-fit rounded-full border border-emerald-400/20 bg-emerald-400/10 px-3 py-1 text-xs text-emerald-300">Email verified</span></div>
              <div className="mt-5 grid gap-3 sm:grid-cols-2">
                <div className="rounded-xl border border-white/[0.07] bg-white/[0.025] p-4"><p className="text-[11px] uppercase tracking-wider text-slate-500">Account email</p><p className="mt-2 break-all text-sm text-white">{user.email}</p></div>
                <div className="rounded-xl border border-white/[0.07] bg-white/[0.025] p-4"><p className="text-[11px] uppercase tracking-wider text-slate-500">Workspace identity</p><p className="mt-2 break-all font-mono text-xs text-white">{tenantId || 'Loading…'}</p><button disabled={!tenantId} onClick={() => void copyText(tenantId, 'tenant')} className="mt-3 min-h-9 rounded-lg border border-white/10 px-3 py-2 text-xs text-slate-300 hover:border-[#c9a84c]/40 hover:text-[#e8c96d] disabled:opacity-40">{copied === 'tenant' ? 'Copied' : 'Copy tenant ID'}</button></div>
              </div>
              <p className="mt-4 border-t border-white/[0.07] pt-4 text-xs leading-5 text-slate-500">Security: API secrets are displayed only once at creation. Tenant IDs are identifiers, not credentials. Use key revocation immediately if a secret is exposed. Account email and workspace ownership are managed through the verified sign-in flow.</p>
            </section>
            <section id="integrations" className="grid min-w-0 gap-4 scroll-mt-24 lg:grid-cols-2">
              <div className={panel + ' p-5'}>
                <p className="text-xs font-semibold uppercase tracking-[0.16em] text-[#e8c96d]">Quick start</p>
                <h2 className="mt-2 font-semibold text-white">Make your first request</h2>
                <p className="mt-1 text-sm leading-5 text-slate-400">Send your API key in the request header. Lex resolves the workspace from the credential.</p>
                <pre className="mt-4 max-w-full overflow-x-auto rounded-xl border border-white/[0.07] bg-[#090b11] p-3 text-[11px] leading-6 text-emerald-200 sm:p-4"><code>{[
                  'curl -X POST https://lexaureon.com/api/lex/govern \\',
                  '  -H "x-lex-api-key: lex_sk_YOUR_KEY" \\',
                  '  -H "Content-Type: application/json" \\',
                  '  -d \'{"prompt":"Review this action","session_id":"my-app"}\'',
                ].join('\n')}</code></pre>
              </div>
              <div className={panel + ' p-5'}><p className="text-xs font-semibold uppercase tracking-[0.16em] text-[#e8c96d]">Credential safety</p><h2 className="mt-2 font-semibold text-white">Keep your workspace secure</h2><ul className="mt-3 space-y-3 text-sm leading-5 text-slate-400"><li className="flex gap-2"><span className="text-emerald-300">✓</span><span>Store secrets in server-side environment variables, never in browser code.</span></li><li className="flex gap-2"><span className="text-emerald-300">✓</span><span>Use a separate key for each app or environment.</span></li><li className="flex gap-2"><span className="text-emerald-300">✓</span><span>Revoke exposed or unused credentials immediately.</span></li></ul><p className="mt-4 border-t border-white/[0.07] pt-3 text-xs leading-5 text-slate-500">Tenant IDs identify workspaces; API keys authenticate requests. Never treat a tenant ID as a secret or as proof of access.</p></div>
            </section>
          </>
        )}

        <footer className="mt-10 flex flex-col gap-2 border-t border-white/[0.07] pt-5 text-xs text-slate-600 sm:flex-row sm:items-center sm:justify-between"><span>Lex Aureon · Constitutional AI Governance</span><span>Identity · Tenant · Governance · Audit</span></footer>
      </div>
      {showAuth && <AuthModal onClose={() => setShowAuth(false)} />}
      {showUpgrade && <BitcoinUpgradeModal onClose={() => setShowUpgrade(false)} />}
    </main>
  );
}
