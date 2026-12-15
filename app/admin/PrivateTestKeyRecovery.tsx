'use client';

import { useMemo, useState } from 'react';

type CandidateStatus =
  | 'already_bound'
  | 'ready'
  | 'tenantless_ready'
  | 'owner_recovery_ready'
  | 'owner_mismatch'
  | 'incomplete_tenant_state'
  | 'expired'
  | 'exhausted'
  | 'missing_tenant';

type Candidate = {
  id: string;
  name: string;
  tenant_id: string | null;
  expires_at: number | null;
  runs_used: number;
  runs_limit: number;
  status: CandidateStatus;
};

type ApiResponse = {
  ok?: boolean;
  error?: string;
  dry_run?: boolean;
  owner_email?: string;
  tenant_id?: string;
  candidates?: Candidate[];
  rebound?: string[];
  alreadyBound?: string[];
  message?: string;
};

const RECOVERY_CONFIRMATION = 'CONFIRM_OWNER_RECOVERY_FOR_SELECTED_ACTIVE_PRIVATE_TEST_KEYS';
const READY_STATUS: CandidateStatus[] = ['owner_recovery_ready', 'tenantless_ready'];
const statusLabels: Record<CandidateStatus, string> = {
  already_bound: 'Already under owner',
  ready: 'Strict rebind available',
  tenantless_ready: 'Owner matches · ready',
  owner_recovery_ready: 'Recovery eligible',
  owner_mismatch: 'Owner mismatch',
  incomplete_tenant_state: 'Incomplete records · blocked',
  expired: 'Expired · excluded',
  exhausted: 'Quota exhausted · excluded',
  missing_tenant: 'Conflicting records · blocked',
};

function dateLabel(value: number | null): string {
  if (value === null) return 'No expiry';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? 'Unknown expiry' : date.toLocaleDateString();
}

export default function PrivateTestKeyRecovery() {
  const [adminPassword, setAdminPassword] = useState('');
  const [candidates, setCandidates] = useState<Candidate[] | null>(null);
  const [ownerEmail, setOwnerEmail] = useState('');
  const [ownerTenantId, setOwnerTenantId] = useState('');
  const [selected, setSelected] = useState<string[]>([]);
  const [confirmation, setConfirmation] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [result, setResult] = useState<string[]>([]);

  const eligible = useMemo(
    () => (candidates ?? []).filter(candidate => READY_STATUS.includes(candidate.status)),
    [candidates],
  );

  const callBindingRoute = async (body: Record<string, unknown>): Promise<ApiResponse> => {
    const response = await fetch('/api/admin/mcp-test-key/bind', {
      method: 'POST',
      cache: 'no-store',
      headers: {
        'Content-Type': 'application/json',
        'X-Admin-Password': adminPassword,
      },
      body: JSON.stringify(body),
    });
    const data = await response.json() as ApiResponse;
    if (!response.ok) throw new Error(data.error || 'Private-test key operation failed.');
    return data;
  };

  const preview = async () => {
    if (!adminPassword.trim()) {
      setError('Enter the admin password to load the private-test key preview.');
      return;
    }
    setBusy(true);
    setError('');
    setNotice('');
    setResult([]);
    setConfirmation('');
    try {
      const data = await callBindingRoute({ action: 'preview' });
      setCandidates(data.candidates ?? []);
      setOwnerEmail(data.owner_email ?? '');
      setOwnerTenantId(data.tenant_id ?? '');
      setSelected([]);
      setNotice('Preview complete. No keys or approvals were changed.');
    } catch (err) {
      setCandidates(null);
      setError(err instanceof Error ? err.message : 'Could not load private-test key preview.');
    } finally {
      setBusy(false);
    }
  };

  const toggleKey = (id: string) => {
    setSelected(current => current.includes(id) ? current.filter(item => item !== id) : [...current, id]);
  };

  const applyRecovery = async () => {
    if (!candidates || selected.length === 0) {
      setError('Select at least one eligible key from the current preview.');
      return;
    }
    if (confirmation !== RECOVERY_CONFIRMATION) {
      setError(`Type the exact phrase to apply: ${RECOVERY_CONFIRMATION}`);
      return;
    }
    setBusy(true);
    setError('');
    setNotice('');
    setResult([]);
    try {
      const data = await callBindingRoute({
        action: 'rebind',
        key_ids: selected,
        confirmation: RECOVERY_CONFIRMATION,
      });
      setResult(data.rebound ?? []);
      setSelected([]);
      setConfirmation('');
      setNotice(data.message ?? 'Selected key recovery completed.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Recovery did not complete. Refresh the preview before retrying.');
      // A failed or indeterminate request must not leave a stale selection actionable.
      setSelected([]);
      setConfirmation('');
      setBusy(false);
      return;
    }
    try {
      // Refresh from the server so the panel reflects committed state only.
      const refreshed = await callBindingRoute({ action: 'preview' });
      setCandidates(refreshed.candidates ?? []);
      setOwnerEmail(refreshed.owner_email ?? ownerEmail);
      setOwnerTenantId(refreshed.tenant_id ?? ownerTenantId);
    } catch {
      setNotice('Recovery was accepted. The status refresh failed, so reload the preview before any further action.');
    } finally {
      setBusy(false);
    }
  };

  const discardCredential = () => {
    setAdminPassword('');
    setCandidates(null);
    setSelected([]);
    setConfirmation('');
    setOwnerEmail('');
    setOwnerTenantId('');
    setError('');
    setNotice('Admin credential and preview cleared from this page.');
    setResult([]);
  };

  const eligibleIdSet = new Set(eligible.map(candidate => candidate.id));
  const canSelectAll = eligible.length > 0;
  const allSelected = canSelectAll && eligible.every(candidate => selected.includes(candidate.id));

  return (
    <section aria-labelledby="private-test-recovery-title" className="mb-6 rounded-xl border p-4 sm:p-5" style={{ background: 'var(--bg-hover)', borderColor: 'var(--border)' }}>
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div>
          <p className="font-mono text-[10px] tracking-[0.16em] text-amber-300">OWNER RECOVERY</p>
          <h2 id="private-test-recovery-title" className="mt-1 text-base font-semibold text-white">Private-test keys</h2>
          <p className="mt-1 max-w-2xl text-xs leading-5 text-slate-400">Securely preview legacy key bindings and recover only the keys you select. Expired keys are never eligible; this panel never displays API key secrets.</p>
        </div>
        <button type="button" onClick={() => void preview()} disabled={busy || !adminPassword.trim()} className="min-h-11 w-full shrink-0 rounded-lg border px-4 py-2 text-sm font-semibold text-white disabled:cursor-not-allowed disabled:opacity-50 sm:w-auto" style={{ borderColor: 'rgba(201,168,76,0.45)', background: 'rgba(201,168,76,0.12)' }}>
          {busy ? 'Working…' : candidates ? 'Refresh preview' : 'Load preview'}
        </button>
      </div>

      <div className="mt-4 grid gap-2 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-end">
        <label className="block text-xs font-medium text-slate-300" htmlFor="private-test-admin-password">
          Admin password
          <input
            id="private-test-admin-password"
            type="password"
            autoComplete="current-password"
            value={adminPassword}
            onChange={event => setAdminPassword(event.target.value)}
            onKeyDown={event => { if (event.key === 'Enter') void preview(); }}
            placeholder="Used for this page only; not saved"
            className="mt-1.5 min-h-11 w-full rounded-lg border bg-black/20 px-3 text-sm text-white outline-none focus:border-amber-300"
            style={{ borderColor: 'var(--border)' }}
          />
        </label>
        {adminPassword && <button type="button" onClick={discardCredential} disabled={busy} className="min-h-11 rounded-lg border px-3 py-2 text-xs text-slate-300 disabled:opacity-50" style={{ borderColor: 'var(--border)' }}>Clear credential</button>}
      </div>

      {ownerEmail && <div className="mt-4 rounded-lg border p-3 text-xs" style={{ borderColor: 'var(--border)', background: 'rgba(0,0,0,0.14)' }}>
        <p className="text-slate-400">Verified owner target</p>
        <p className="mt-1 break-all font-medium text-white">{ownerEmail}</p>
        <p className="mt-1 break-all font-mono text-[10px] text-slate-500">{ownerTenantId}</p>
      </div>}

      {error && <p role="alert" className="mt-3 rounded-lg border border-red-400/30 bg-red-400/10 px-3 py-2 text-xs leading-5 text-red-200">{error}</p>}
      {notice && <p role="status" className="mt-3 rounded-lg border border-emerald-400/20 bg-emerald-400/10 px-3 py-2 text-xs leading-5 text-emerald-200">{notice}</p>}
      {result.length > 0 && <div className="mt-3 rounded-lg border border-emerald-400/30 bg-emerald-400/5 p-3">
        <p className="text-xs font-semibold text-emerald-200">Recovered {result.length} key{result.length === 1 ? '' : 's'}</p>
        <p className="mt-1 text-[11px] leading-5 text-slate-300">IDs only; credentials are not shown.</p>
        <ul className="mt-2 flex flex-wrap gap-2">{result.map(id => <li key={id} className="rounded bg-black/20 px-2 py-1 font-mono text-[10px] text-slate-200">{id}</li>)}</ul>
      </div>}

      {candidates && <>
        <div className="mt-4 flex flex-col gap-2 border-t pt-4 sm:flex-row sm:items-center sm:justify-between" style={{ borderColor: 'var(--border)' }}>
          <div>
            <p className="text-sm font-semibold text-white">Preview inventory</p>
            <p className="mt-1 text-xs text-slate-400">{eligible.length} eligible · {candidates.filter(item => item.status === 'expired').length} expired and excluded · {selected.length} selected</p>
          </div>
          <button type="button" disabled={!canSelectAll || busy} onClick={() => setSelected(allSelected ? [] : eligible.map(item => item.id))} className="min-h-10 rounded-lg border px-3 py-2 text-xs font-semibold text-slate-200 disabled:opacity-50" style={{ borderColor: 'var(--border)' }}>
            {allSelected ? 'Clear eligible selection' : 'Select eligible keys'}
          </button>
        </div>
        {candidates.length === 0 ? <p className="mt-3 rounded-lg border p-4 text-center text-xs text-slate-400" style={{ borderColor: 'var(--border)' }}>No private-test keys were returned.</p>
          : <div className="mt-3 space-y-2">{candidates.map(candidate => {
            const canSelect = eligibleIdSet.has(candidate.id);
            const isSelected = selected.includes(candidate.id);
            return <label key={candidate.id} className="flex min-w-0 items-start gap-3 rounded-lg border p-3" style={{ borderColor: isSelected ? 'rgba(201,168,76,0.55)' : 'var(--border)', background: isSelected ? 'rgba(201,168,76,0.08)' : 'rgba(0,0,0,0.12)', opacity: canSelect ? 1 : 0.82 }}>
              <input type="checkbox" checked={isSelected} disabled={!canSelect || busy} onChange={() => toggleKey(candidate.id)} className="mt-1 h-5 w-5 shrink-0 accent-amber-400 disabled:opacity-50" aria-label={`${canSelect ? 'Select' : 'Not eligible'} private-test key ${candidate.id}`} />
              <span className="min-w-0 flex-1">
                <span className="flex flex-wrap items-center justify-between gap-2">
                  <span className="break-all font-mono text-xs text-white">{candidate.id}</span>
                  <span className={`rounded-full px-2 py-1 text-[10px] font-semibold ${candidate.status === 'expired' || candidate.status === 'exhausted' || candidate.status === 'incomplete_tenant_state' || candidate.status === 'missing_tenant' ? 'bg-red-400/10 text-red-200' : canSelect ? 'bg-amber-300/10 text-amber-200' : 'bg-slate-500/10 text-slate-300'}`}>{statusLabels[candidate.status]}</span>
                </span>
                <span className="mt-1 block break-words text-xs text-slate-400">{candidate.name}</span>
                <span className="mt-2 flex flex-wrap gap-x-4 gap-y-1 font-mono text-[10px] text-slate-500">
                  <span>Usage {candidate.runs_used.toLocaleString()} / {candidate.runs_limit.toLocaleString()}</span>
                  <span>{dateLabel(candidate.expires_at)}</span>
                </span>
              </span>
            </label>;
          })}</div>}

        {selected.length > 0 && <div className="mt-4 rounded-xl border p-3 sm:p-4" style={{ borderColor: 'rgba(201,168,76,0.35)', background: 'rgba(201,168,76,0.05)' }}>
          <h3 className="text-sm font-semibold text-white">Confirm selected recovery</h3>
          <p className="mt-1 text-xs leading-5 text-slate-400">The API key ID, secret, plan, quota, usage and expiry are preserved. Existing approval requests are not transferred. If any selected key is no longer eligible or has conflicting records, the batch is rejected.</p>
          <label htmlFor="private-test-recovery-confirmation" className="mt-3 block text-xs font-medium text-slate-300">Type the confirmation phrase exactly
            <input id="private-test-recovery-confirmation" autoComplete="off" value={confirmation} onChange={event => setConfirmation(event.target.value)} className="mt-1.5 min-h-11 w-full rounded-lg border bg-black/20 px-3 font-mono text-xs text-white outline-none focus:border-amber-300" style={{ borderColor: 'var(--border)' }} />
          </label>
          <p className="mt-2 break-all font-mono text-[10px] leading-5 text-slate-500">{RECOVERY_CONFIRMATION}</p>
          <button type="button" onClick={() => void applyRecovery()} disabled={busy || confirmation !== RECOVERY_CONFIRMATION || selected.some(id => !eligibleIdSet.has(id))} className="mt-3 min-h-12 w-full rounded-lg px-4 py-3 text-sm font-bold text-black disabled:cursor-not-allowed disabled:opacity-40" style={{ background: 'linear-gradient(135deg, #c9a84c, #e8c96d)' }}>
            {busy ? 'Applying recovery…' : `Recover ${selected.length} selected key${selected.length === 1 ? '' : 's'}`}
          </button>
        </div>}
      </>}
      <p className="mt-4 border-t pt-3 text-[10px] leading-4 text-slate-500" style={{ borderColor: 'var(--border)' }}>The admin password stays only in this page&apos;s current memory and is cleared when you choose Clear credential or leave/reload the page. Use only on the official Lex Aureon site over HTTPS.</p>
    </section>
  );
}
