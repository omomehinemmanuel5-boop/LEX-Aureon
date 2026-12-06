'use client';
import React, { useState } from 'react';
import { COINS } from '@/lib/crypto_coins';

const G = { gold: '#c9a84c', goldL: '#e8c96d', navy: '#07070d', surface: '#0f1017', border: '#1a2030' };

export default function BitcoinUpgradeModal({ onClose }: { onClose: () => void }) {
  const [step, setStep] = useState<'select' | 'confirm' | 'done'>('select');
  const [selected, setSelected] = useState(COINS[0]);
  const [txId, setTxId] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [verifyResult, setVerifyResult] = useState<{ status: string; reason: string; keyIssued?: boolean } | null>(null);

  const submit = async () => {
    if (!txId.trim()) return;
    setSubmitting(true);
    try {
      const res = await fetch('/api/crypto-payments', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          txId: txId.trim(), coin: selected.symbol,
        }),
      });
      const data = await res.json().catch(() => null) as { verification?: { status: string; reason: string }; keyIssued?: boolean; error?: string } | null;
      if (!res.ok) {
        setVerifyResult({ status: 'error', reason: data?.error || 'Payment submission failed. Please retry.' });
      } else if (data?.verification) {
        setVerifyResult({ ...data.verification, keyIssued: data.keyIssued });
      } else {
        setVerifyResult({ status: 'submitted', reason: 'Submission received, but no verification result was returned. Contact support before assuming paid access is active.' });
      }
    } catch {
      setVerifyResult({ status: 'error', reason: 'Network error. The payment proof was not confirmed as received; retry or contact support.' });
    } finally {
      setStep('done');
      setSubmitting(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center overflow-y-auto p-3 sm:p-4"
      style={{ background: 'rgba(0,0,0,0.85)', backdropFilter: 'blur(8px)' }}
      onClick={e => e.target === e.currentTarget && onClose()}>

      <div className="max-h-[90dvh] w-full max-w-md overflow-y-auto overscroll-contain rounded-2xl"
        style={{ background: G.surface, border: `1px solid ${G.border}` }}>

        {/* Header */}
        <div className="flex items-center justify-between p-5" style={{ borderBottom: `1px solid ${G.border}` }}>
          <div>
            <p style={{ fontFamily: 'monospace', fontSize: 10, letterSpacing: '0.15em', color: G.gold, textTransform: 'uppercase' }}>
              Upgrade to Sovereign
            </p>
            <h2 className="text-white font-bold text-lg mt-0.5">
              {step === 'select' ? 'Choose Asset' : step === 'confirm' ? 'Submit Existing Payment Proof' : verifyResult?.status === 'verified' && verifyResult.keyIssued ? 'Payment Verified' : verifyResult?.status === 'error' ? 'Submission Failed' : 'Payment Status'}
            </h2>
          </div>
          <button onClick={onClose} className="text-slate-500 hover:text-white text-xl leading-none">×</button>
        </div>

        <div className="p-5">

          {/* STEP 1 — Select coin */}
          {step === 'select' && (
            <>
              <p className="text-slate-400 text-sm mb-4">Select a payment asset. Confirm the current amount and network with Lex support before sending; displayed amounts are indicative estimates.</p>
              <div className="grid grid-cols-2 gap-2 mb-5">
                {COINS.map(coin => (
                  <button key={coin.id}
                    onClick={() => setSelected(coin)}
                    className="flex items-center gap-2.5 p-3 rounded-xl text-left transition-all"
                    style={{
                      background: selected.id === coin.id ? `${coin.color}18` : '#060810',
                      border: `1px solid ${selected.id === coin.id ? coin.color : G.border}`,
                    }}>
                    <span style={{ fontSize: 18, width: 24, textAlign: 'center', color: coin.color }}>{coin.icon}</span>
                    <div>
                      <div className="text-white text-xs font-bold">{coin.symbol}</div>
                      <div className="text-slate-500 text-xs">{coin.name}</div>
                    </div>
                  </button>
                ))}
              </div>

              <div className="rounded-xl border border-amber-400/25 bg-amber-400/[0.07] p-4 mb-5">
                <p className="text-sm font-semibold text-amber-200">New crypto checkout is temporarily paused.</p>
                <p className="mt-2 text-xs leading-5 text-slate-300">The stored exchange rates are not live quotes. Do not send funds using an amount or address from an earlier checkout screen. If you have already paid, select the asset above and submit the transaction hash for manual review.</p>
              </div>

              <button onClick={() => setStep('confirm')}
                className="w-full py-3 rounded-xl font-bold text-sm transition-all"
                style={{ background: `linear-gradient(135deg, ${G.gold}, ${G.goldL})`, color: '#07070d' }}>
                Already paid? Submit transaction proof →
              </button>
            </>
          )}

          {/* STEP 3 — Submit TX */}
          {step === 'confirm' && (
            <>
              <p className="text-slate-300 text-sm mb-4">
                Submit your transaction hash from your signed-in account. The proof is tied to your Lex tenant and recorded for manual review. Automatic verification and key issuance are currently paused; do not send funds until support confirms the current amount.
              </p>
              <div className="mb-3">
                <label className="text-xs text-slate-500 mb-1.5 block" style={{ fontFamily: 'monospace', letterSpacing: '0.1em' }}>
                  TRANSACTION ID (TXID / HASH)
                </label>
                <input value={txId} onChange={e => setTxId(e.target.value)}
                  placeholder="Paste your transaction hash..."
                  className="w-full rounded-xl px-4 py-3 text-sm text-white outline-none"
                  style={{ background: '#060810', border: `1px solid ${G.border}`, fontFamily: 'monospace' }} />
              </div>
              <button onClick={submit} disabled={!txId.trim() || submitting}
                className="w-full py-3 rounded-xl font-bold text-sm transition-all mb-3 disabled:opacity-50"
                style={{ background: `linear-gradient(135deg, ${G.gold}, ${G.goldL})`, color: '#07070d' }}>
                {submitting ? 'Verifying on-chain...' : 'Submit Payment Proof →'}
              </button>
              <button onClick={() => setStep('select')} className="w-full text-slate-500 text-sm hover:text-slate-300 transition-colors">
                ← Back to asset selection
              </button>
            </>
          )}

          {/* STEP 4 — Done */}
          {step === 'done' && (
            <div className="text-center py-6">
              <div className="text-4xl mb-4">{verifyResult?.status === 'verified' && verifyResult.keyIssued ? '✓' : verifyResult?.status === 'error' || verifyResult?.status === 'failed' ? '!' : '⌛'}</div>
              <h3 className="text-white font-bold text-lg mb-2">
                {verifyResult?.status === 'verified' && verifyResult.keyIssued ? 'Payment Verified' : verifyResult?.status === 'error' || verifyResult?.status === 'failed' ? 'Could Not Confirm Submission' : verifyResult?.status === 'needs_review' ? 'Manual Review Required' : 'Payment Proof Received'}
              </h3>
              <p className="text-slate-400 text-sm leading-6 mb-6">
                {verifyResult?.reason || 'The payment proof has been submitted.'} {verifyResult?.keyIssued ? 'A 30-day Sovereign key is associated with this payment and can be managed from /keys.' : 'No paid access is active until a reviewer confirms the payment and key provisioning is completed.'}
              </p>
              <button onClick={onClose}
                className="px-6 py-2.5 rounded-xl font-bold text-sm"
                style={{ background: `linear-gradient(135deg, ${G.gold}, ${G.goldL})`, color: '#07070d' }}>
                Close
              </button>
            </div>
          )}

        </div>

        {/* Footer */}
        {step !== 'done' && (
          <div style={{ borderTop: `1px solid ${G.border}`, padding: '10px 20px' }}>
            <p style={{ fontFamily: 'monospace', fontSize: 9, color: '#4a5870', textAlign: 'center', letterSpacing: '0.1em' }}>
              NEW CHECKOUT PAUSED · EXISTING PAYMENT PROOFS MANUAL REVIEW ONLY
            </p>
          </div>
        )}
      </div>
    </div>
  );
}
