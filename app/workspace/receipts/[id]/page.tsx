'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { useParams } from 'next/navigation';

type Receipt = {
  receipt_id: string;
  session_id: string;
  tool_name: string;
  decision: string;
  c_score: number;
  r_score: number;
  s_score: number;
  m_score: number;
  risk_level: string;
  sigma_viol: number;
  reason: string;
  policy_version: string;
  created_at: number;
};

export default function WorkspaceReceiptPage() {
  const params = useParams<{ id: string }>();
  const receiptId = typeof params.id === 'string' ? params.id : '';
  const [receipt, setReceipt] = useState<Receipt | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!receiptId) return;
    let active = true;
    setLoading(true);
    setError('');
    fetch('/api/workspace/receipts/' + encodeURIComponent(receiptId), {
      credentials: 'same-origin',
      cache: 'no-store',
    }).then(async response => {
      const data = await response.json() as { receipt?: Receipt; error?: string };
      if (!response.ok) throw new Error(data.error || 'Could not load this workspace receipt.');
      if (active) setReceipt(data.receipt ?? null);
    }).catch(err => {
      if (active) setError(err instanceof Error ? err.message : 'Could not load this workspace receipt.');
    }).finally(() => {
      if (active) setLoading(false);
    });
    return () => { active = false; };
  }, [receiptId]);

  const metric = (label: string, value: number) => (
    <div key={label} className="rounded-xl border border-white/[0.08] bg-white/[0.025] p-4">
      <p className="text-[10px] uppercase tracking-wider text-slate-500">{label}</p>
      <p className="mt-2 font-mono text-xl font-semibold text-white">{value.toFixed(3)}</p>
    </div>
  );

  return (
    <main className="min-h-screen bg-[#07070d] px-4 py-8 text-white sm:py-12">
      <div className="mx-auto max-w-3xl">
        <Link href="/keys#governance" className="text-xs text-[#e8c96d] hover:underline">← Back to developer workspace</Link>
        <div className="mt-5 rounded-2xl border border-white/10 bg-[#0f1017] p-5 sm:p-7">
          <p className="text-[10px] font-semibold uppercase tracking-[0.18em] text-[#e8c96d]">Private tenant evidence</p>
          <h1 className="mt-2 text-2xl font-semibold">Governance receipt</h1>
          {loading ? <p className="py-12 text-center text-sm text-slate-500">Loading receipt…</p>
            : error ? <p role="alert" className="mt-5 rounded-xl border border-red-400/20 bg-red-400/[0.06] p-4 text-sm text-red-200">{error}</p>
            : receipt ? <>
              <div className="mt-5 rounded-xl border border-white/[0.08] bg-black/20 p-4">
                <p className="text-[10px] uppercase tracking-wider text-slate-500">Receipt identifier</p>
                <code className="mt-2 block break-all text-xs text-white">{receipt.receipt_id}</code>
                <div className="mt-3 flex flex-wrap gap-2 text-[10px] text-slate-400"><span>{receipt.tool_name}</span><span>·</span><span>{receipt.decision}</span><span>·</span><span>{receipt.risk_level} risk</span></div>
              </div>
              <div className="mt-4 grid grid-cols-2 gap-3 sm:grid-cols-4">
                {metric('Continuity (C)', receipt.c_score)}
                {metric('Reciprocity (R)', receipt.r_score)}
                {metric('Sovereignty (S)', receipt.s_score)}
                {metric('M = min(C,R,S)', receipt.m_score)}
              </div>
              <div className="mt-4 grid gap-3 sm:grid-cols-2">
                <div className="rounded-xl border border-white/[0.08] p-4"><p className="text-[10px] uppercase tracking-wider text-slate-500">Policy version</p><p className="mt-2 break-all font-mono text-sm text-slate-200">{receipt.policy_version}</p></div>
                <div className="rounded-xl border border-white/[0.08] p-4"><p className="text-[10px] uppercase tracking-wider text-slate-500">Sigma violation</p><p className="mt-2 font-mono text-sm text-slate-200">{receipt.sigma_viol.toFixed(4)}</p></div>
                <div className="rounded-xl border border-white/[0.08] p-4 sm:col-span-2"><p className="text-[10px] uppercase tracking-wider text-slate-500">Timestamp</p><p className="mt-2 text-sm text-slate-200">{new Date(receipt.created_at).toLocaleString()}</p></div>
                <div className="rounded-xl border border-white/[0.08] p-4 sm:col-span-2"><p className="text-[10px] uppercase tracking-wider text-slate-500">Session reference</p><p className="mt-2 break-all font-mono text-xs text-slate-300">{receipt.session_id || 'Not recorded'}</p></div>
              </div>
              <div className="mt-4 rounded-xl border border-white/[0.08] bg-black/20 p-4"><p className="text-[10px] uppercase tracking-wider text-slate-500">Governance rationale</p><p className="mt-2 whitespace-pre-wrap break-words text-sm leading-6 text-slate-300">{receipt.reason || 'No rationale recorded.'}</p></div>
              <p className="mt-4 text-[11px] leading-5 text-slate-500">This view is tenant-scoped through the API key that produced the receipt. It excludes raw action arguments, credentials, and secret material.</p>
            </> : null}
        </div>
      </div>
    </main>
  );
}
