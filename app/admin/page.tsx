'use client';
import { useCallback, useState, useEffect } from 'react';
import PrivateTestKeyRecovery from './PrivateTestKeyRecovery';

const G = { gold: '#c9a84c', goldL: '#e8c96d', navy: 'var(--bg-primary)', surface: 'var(--bg-hover)', border: 'var(--border)' };

type Lead = {
  id: number; email: string; source: string; plan: string;
  tx_id: string | null; amount: string | null; coin: string | null; created_at: string;
};

type CryptoPayment = {
  id: string; email: string; tenant_id: string; coin: string; amount: string;
  destination_address: string; quote_status: string; status: string;
  verification_reason: string; created_at: number; tx_id: string; key_issued: boolean;
};

export default function AdminPage() {
  const [leads, setLeads] = useState<Lead[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [filter, setFilter] = useState('all');
  const [copied, setCopied] = useState(false);
  const [cryptoPayments, setCryptoPayments] = useState<CryptoPayment[]>([]);
  const [paymentsLoading, setPaymentsLoading] = useState(true);
  const [paymentsError, setPaymentsError] = useState('');
  const [paymentAction, setPaymentAction] = useState('');
  const [paymentNotice, setPaymentNotice] = useState('');
  const [issuedKey, setIssuedKey] = useState('');

  const refreshPayments = useCallback(async () => {
    setPaymentsLoading(true);
    setPaymentsError('');
    try {
      const response = await fetch('/api/admin/crypto-payments', { cache: 'no-store' });
      const data = await response.json() as { payments?: CryptoPayment[]; error?: string };
      if (!response.ok) throw new Error(data.error || 'Could not load crypto payment review queue.');
      setCryptoPayments(data.payments ?? []);
    } catch (err) {
      setPaymentsError(err instanceof Error ? err.message : 'Could not load crypto payment review queue.');
      setCryptoPayments([]);
    } finally {
      setPaymentsLoading(false);
    }
  }, []);

  const copyIssuedKey = async () => {
    try {
      await navigator.clipboard.writeText(issuedKey);
      setPaymentNotice('One-time API key copied to clipboard.');
    } catch {
      setPaymentNotice('Clipboard access was blocked. Select and copy the key manually.');
    }
  };

  const reviewPayment = async (payment: CryptoPayment, action: 'approve' | 'reject') => {
    const note = window.prompt(action === 'approve'
      ? 'Record the evidence you independently checked (network, recipient, amount and confirmations). Minimum 20 characters:'
      : 'Record the reason for rejecting this payment (minimum 20 characters):');
    if (!note?.trim()) return;
    const confirmVerified = action === 'approve'
      ? window.confirm('I independently verified the transaction on the correct network, recipient, amount and finality. Issue the tenant-bound 30-day Sovereign key now?')
      : false;
    if (action === 'approve' && !confirmVerified) return;
    setPaymentAction(payment.id);
    setPaymentNotice('');
    setIssuedKey('');
    setPaymentsError('');
    try {
      const response = await fetch('/api/admin/crypto-payments', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: payment.id, action, note: note.trim(), confirmVerified }),
      });
      const data = await response.json() as { error?: string; key?: string | null; deliverySent?: boolean };
      if (!response.ok) throw new Error(data.error || 'Payment review failed.');
      if (data.key) setIssuedKey(data.key);
      setPaymentNotice(action === 'reject'
        ? 'Payment marked as rejected.'
        : data.deliverySent
          ? 'Payment approved. The Sovereign key was provisioned and the delivery email was accepted.'
          : 'Payment approved. The tenant-bound Sovereign key was provisioned; copy the one-time key below and deliver it securely.');
      await refreshPayments();
    } catch (err) {
      setPaymentsError(err instanceof Error ? err.message : 'Payment review failed.');
    } finally {
      setPaymentAction('');
    }
  };

  useEffect(() => {
    fetch('/api/leads')
      .then(r => r.json())
      .then(d => { setLeads(d.leads || []); setLoading(false); })
      .catch(() => { setError('Failed to load leads'); setLoading(false); });
    void refreshPayments();
  }, [refreshPayments]);

  const refresh = () => {
    setLoading(true);
    void refreshPayments();
    fetch('/api/leads')
      .then(r => r.json())
      .then(d => { setLeads(d.leads || []); setLoading(false); })
      .catch(() => setLoading(false));
  };

  const exportCSV = () => {
    const rows = [
      ['Email', 'Plan', 'Source', 'Coin', 'Amount', 'TX ID', 'Date'],
      ...filtered.map(l => [l.email, l.plan, l.source, l.coin ?? '', l.amount ?? '', l.tx_id ?? '', l.created_at]),
    ];
    const csv = rows.map(r => r.join(',')).join('\n');
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv' }));
    a.download = `leads-${new Date().toISOString().split('T')[0]}.csv`;
    a.click();
  };

  const copyEmails = () => {
    navigator.clipboard.writeText(filtered.map(l => l.email).join('\n'));
    setCopied(true); setTimeout(() => setCopied(false), 2000);
  };

  const filtered = filter === 'all' ? leads
    : filter === 'paid' ? leads.filter(l => l.tx_id)
    : leads.filter(l => l.plan === filter);

  const stats = {
    total: leads.length,
    paid: cryptoPayments.filter(payment => payment.status === 'verified').length,
    sovereign: leads.filter(l => l.plan === 'sovereign').length,
    today: leads.filter(l => l.created_at?.startsWith(new Date().toISOString().split('T')[0])).length,
  };

  return (
    <div className="min-h-screen" style={{ background: G.navy, color: 'var(--text-primary)' }}>
      <div style={{ background: G.surface, borderBottom: `1px solid ${G.border}` }}>
        <div className="max-w-5xl mx-auto px-4 py-4 flex items-center justify-between">
          <div>
            <span style={{ fontFamily: 'monospace', fontSize: 10, letterSpacing: '0.15em', color: G.gold }}>LEX AUREON</span>
            <h1 className="text-white font-bold text-lg">Admin Dashboard</h1>
          </div>
          <div className="flex gap-2">
            <button onClick={refresh} disabled={loading}
              className="text-xs px-3 py-1.5 rounded-lg"
              style={{ background: 'rgba(255,255,255,0.05)', color: '#8a9ab0', border: `1px solid ${G.border}` }}>
              {loading ? '...' : '↺'}
            </button>
            <button onClick={copyEmails}
              className="text-xs px-3 py-1.5 rounded-lg font-bold"
              style={{ background: 'rgba(201,168,76,0.15)', color: G.gold, border: `1px solid rgba(201,168,76,0.3)` }}>
              {copied ? '✓ Copied' : '📋 Emails'}
            </button>
            <button onClick={exportCSV}
              className="text-xs px-3 py-1.5 rounded-lg font-bold"
              style={{ background: `linear-gradient(135deg, ${G.gold}, ${G.goldL})`, color: '#07070d' }}>
              ↓ CSV
            </button>
          </div>
        </div>
      </div>

      <div className="max-w-5xl mx-auto px-4 py-6">
        <PrivateTestKeyRecovery />

        <div className="grid grid-cols-2 gap-3 mb-6 md:grid-cols-4">
          {[
            { label: 'Total Leads', value: stats.total, color: '#4b8fff' },
            { label: 'Today', value: stats.today, color: '#00e5a0' },
            { label: 'Sovereign', value: stats.sovereign, color: G.gold },
            { label: 'Paid (Crypto)', value: stats.paid, color: '#f7931a' },
          ].map(s => (
            <div key={s.label} className="rounded-xl p-4" style={{ background: G.surface, border: `1px solid ${G.border}` }}>
              <div style={{ fontFamily: 'monospace', fontSize: 9, letterSpacing: '0.15em', color: '#4a5870', textTransform: 'uppercase', marginBottom: 4 }}>{s.label}</div>
              <div style={{ fontSize: 28, fontWeight: 800, color: s.color, fontFamily: 'monospace' }}>{s.value}</div>
            </div>
          ))}
        </div>

        <section className="mb-6 rounded-xl p-4 sm:p-5" style={{ background: G.surface, border: `1px solid ${G.border}` }}>
          <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
            <div><h2 className="text-white font-semibold">Crypto payment review</h2><p className="mt-1 max-w-2xl text-xs leading-5" style={{ color: '#8a9ab0' }}>Authenticated operator queue. Every new submission is unquoted and requires independent network, recipient, amount and finality verification. Approval provisions one tenant-bound 30-day key.</p></div>
            <button onClick={() => void refreshPayments()} disabled={paymentsLoading} className="min-h-9 rounded-lg border px-3 py-2 text-xs" style={{ borderColor: G.border, color: '#c4cfe0' }}>{paymentsLoading ? 'Refreshing…' : 'Refresh payments'}</button>
          </div>
          {paymentsError && <p role="alert" className="mt-3 rounded-lg border border-red-400/30 bg-red-400/10 px-3 py-2 text-xs text-red-200">{paymentsError}</p>}
          {paymentNotice && <p role="status" className="mt-3 rounded-lg border border-emerald-400/20 bg-emerald-400/10 px-3 py-2 text-xs text-emerald-200">{paymentNotice}</p>}
          {issuedKey && <div className="mt-3 rounded-lg border border-emerald-400/30 bg-black/20 p-3"><p className="text-xs font-semibold text-emerald-200">One-time API key — copy and deliver securely</p><code className="mt-2 block break-all text-xs text-white">{issuedKey}</code><button onClick={() => void copyIssuedKey()} className="mt-3 min-h-9 rounded-lg px-3 py-2 text-xs font-semibold" style={{ background: G.gold, color: '#07070d' }}>Copy key</button><button onClick={() => setIssuedKey('')} className="ml-2 min-h-9 rounded-lg border px-3 py-2 text-xs" style={{ borderColor: G.border, color: '#c4cfe0' }}>Hide key</button></div>}
          {paymentsLoading ? <p className="py-6 text-center text-xs" style={{ color: '#8a9ab0' }}>Loading payment records…</p>
            : cryptoPayments.length === 0 ? <p className="py-6 text-center text-xs" style={{ color: '#8a9ab0' }}>No crypto payment submissions in the latest 100 records.</p>
            : <div className="mt-4 space-y-3">{cryptoPayments.map(payment => <article key={payment.id} className="min-w-0 rounded-xl border p-3 sm:p-4" style={{ borderColor: G.border, background: 'rgba(0,0,0,0.14)' }}>
              <div className="flex flex-wrap items-center justify-between gap-2"><div className="min-w-0"><p className="break-all text-sm font-semibold text-white">{payment.email}</p><p className="mt-1 font-mono text-[10px]" style={{ color: '#8a9ab0' }}>{payment.coin} · {payment.id} · {new Date(payment.created_at * 1000).toLocaleString()}</p></div><span className="rounded-full px-2.5 py-1 text-[10px] font-semibold uppercase" style={{ background: payment.status === 'verified' ? 'rgba(0,229,160,0.12)' : payment.status === 'needs_review' ? 'rgba(247,147,26,0.12)' : 'rgba(255,255,255,0.06)', color: payment.status === 'verified' ? '#00e5a0' : payment.status === 'needs_review' ? '#f7b955' : '#8a9ab0' }}>{payment.status}</span></div>
              <div className="mt-3 grid min-w-0 gap-3 sm:grid-cols-2">
                <div><p className="text-[10px] uppercase tracking-wider" style={{ color: '#66758c' }}>Transaction hash</p><code className="mt-1 block break-all text-[11px] text-slate-300">{payment.tx_id}</code></div>
                <div><p className="text-[10px] uppercase tracking-wider" style={{ color: '#66758c' }}>Destination</p><code className="mt-1 block break-all text-[11px] text-slate-300">{payment.destination_address || 'Not recorded'}</code></div>
              </div>
              <div className="mt-3 flex flex-wrap gap-x-5 gap-y-1 text-[10px]" style={{ color: '#8a9ab0' }}><span>Amount: {payment.amount}</span><span>Quote: {payment.quote_status}</span><span>Tenant: {payment.tenant_id}</span><span>Key issued: {payment.key_issued ? 'Yes' : 'No'}</span></div>
              {payment.verification_reason && <p className="mt-2 break-words text-xs leading-5" style={{ color: '#8a9ab0' }}>{payment.verification_reason}</p>}
              {(payment.status === 'needs_review' || payment.status === 'pending') && !payment.key_issued && <div className="mt-3 flex flex-wrap gap-2 border-t pt-3" style={{ borderColor: G.border }}>
                <button onClick={() => void reviewPayment(payment, 'approve')} disabled={paymentAction === payment.id} className="min-h-10 rounded-lg px-3 py-2 text-xs font-semibold disabled:opacity-50" style={{ background: G.gold, color: '#07070d' }}>{paymentAction === payment.id ? 'Processing…' : 'Verify manually & issue key'}</button>
                <button onClick={() => void reviewPayment(payment, 'reject')} disabled={paymentAction === payment.id} className="min-h-10 rounded-lg border px-3 py-2 text-xs disabled:opacity-50" style={{ borderColor: 'rgba(255,75,110,0.35)', color: '#ff8297' }}>Reject payment</button>
              </div>}
            </article>)}</div>}
        </section>

        <div className="flex gap-2 mb-4 flex-wrap">
          {['all', 'paid', 'sovereign', 'explorer'].map(f => (
            <button key={f} onClick={() => setFilter(f)}
              className="text-xs px-3 py-1.5 rounded-lg font-bold capitalize"
              style={{
                background: filter === f ? 'rgba(201,168,76,0.15)' : 'rgba(255,255,255,0.03)',
                color: filter === f ? G.gold : '#4a5870',
                border: `1px solid ${filter === f ? 'rgba(201,168,76,0.3)' : G.border}`,
              }}>
              {f}
            </button>
          ))}
        </div>

        <div className="rounded-xl overflow-hidden" style={{ background: G.surface, border: `1px solid ${G.border}` }}>
          {loading ? (
            <div className="p-12 text-center" style={{ color: '#4a5870', fontFamily: 'monospace', fontSize: 12 }}>Loading...</div>
          ) : error ? (
            <div className="p-12 text-center" style={{ color: '#ff4b6e', fontFamily: 'monospace', fontSize: 12 }}>{error}</div>
          ) : filtered.length === 0 ? (
            <div className="p-12 text-center" style={{ color: '#4a5870', fontFamily: 'monospace', fontSize: 12 }}>No leads yet. Share your console link to start collecting.</div>
          ) : (
            <div className="overflow-x-auto">
              <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13 }}>
                <thead>
                  <tr style={{ borderBottom: `1px solid ${G.border}` }}>
                    {['Email', 'Plan', 'Source', 'Payment', 'Date'].map(h => (
                      <th key={h} style={{ fontFamily: 'monospace', fontSize: 9, letterSpacing: '0.12em', color: '#4a5870', textTransform: 'uppercase', textAlign: 'left', padding: '10px 14px' }}>{h}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {filtered.map((lead, i) => (
                    <tr key={lead.id} style={{ borderBottom: i < filtered.length - 1 ? `1px solid rgba(26,32,48,0.5)` : 'none' }}>
                      <td style={{ padding: '12px 14px', color: '#c4cfe0' }}>{lead.email}</td>
                      <td style={{ padding: '12px 14px' }}>
                        <span style={{ fontFamily: 'monospace', fontSize: 10, padding: '2px 7px', borderRadius: 4, background: lead.plan === 'sovereign' ? 'rgba(201,168,76,0.15)' : 'rgba(255,255,255,0.05)', color: lead.plan === 'sovereign' ? G.gold : '#4a5870', border: `1px solid ${lead.plan === 'sovereign' ? 'rgba(201,168,76,0.3)' : G.border}` }}>{lead.plan}</span>
                      </td>
                      <td style={{ padding: '12px 14px', color: '#4a5870', fontFamily: 'monospace', fontSize: 11 }}>{lead.source}</td>
                      <td style={{ padding: '12px 14px' }}>
                        {lead.tx_id ? (
                          <div>
                            <span style={{ color: '#f7931a', fontSize: 11, fontFamily: 'monospace' }}>{lead.coin} · {lead.amount}</span>
                            <div style={{ color: '#4a5870', fontSize: 10, fontFamily: 'monospace', marginTop: 2 }}>{lead.tx_id?.slice(0, 16)}...</div>
                          </div>
                        ) : <span style={{ color: '#4a5870', fontSize: 11 }}>—</span>}
                      </td>
                      <td style={{ padding: '12px 14px', color: '#4a5870', fontFamily: 'monospace', fontSize: 11 }}>{lead.created_at?.slice(0, 16)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
        <p style={{ fontFamily: 'monospace', fontSize: 10, color: '#4a5870', textAlign: 'center', marginTop: 24 }}>⚖ Lex Aureon Admin · {filtered.length} records</p>
      </div>
    </div>
  );
}
