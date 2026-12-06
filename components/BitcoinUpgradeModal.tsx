'use client';
import React, { useState } from 'react';
import { amountForPrice, COINS } from '@/lib/crypto_coins';
import { SOVEREIGN_PRICE_USD } from '@/lib/pricing';

const G = { gold: '#c9a84c', goldL: '#e8c96d', navy: '#07070d', surface: '#0f1017', border: '#1a2030' };

export default function BitcoinUpgradeModal({ onClose }: { onClose: () => void }) {
  const [step, setStep] = useState<'select' | 'pay' | 'confirm' | 'done'>('select');
  const [selected, setSelected] = useState(COINS[0]);
  const [txId, setTxId] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [copied, setCopied] = useState(false);
  const [verifyResult, setVerifyResult] = useState<{ status: string; reason: string; keyIssued?: boolean } | null>(null);

  const copy = (text: string) => {
    navigator.clipboard.writeText(text);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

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
              {step === 'select' ? 'Choose Payment Coin' : step === 'pay' ? `Pay with ${selected.name}` : step === 'confirm' ? 'Confirm Payment' : verifyResult?.status === 'verified' && verifyResult.keyIssued ? 'Payment Verified' : verifyResult?.status === 'error' ? 'Submission Failed' : 'Payment Status'}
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

              {/* Amount preview */}
              <div className="rounded-xl p-3 mb-5 flex justify-between items-center"
                style={{ background: `${selected.color}10`, border: `1px solid ${selected.color}30` }}>
                <span className="text-slate-400 text-sm">Indicative estimate for ${SOVEREIGN_PRICE_USD}</span>
                <span style={{ color: selected.color, fontFamily: 'monospace', fontWeight: 700 }}>
                  ≈ {amountForPrice(selected, SOVEREIGN_PRICE_USD)} {selected.symbol}
                </span>
              </div>

              <button onClick={() => setStep('pay')}
                className="w-full py-3 rounded-xl font-bold text-sm transition-all"
                style={{ background: `linear-gradient(135deg, ${G.gold}, ${G.goldL})`, color: '#07070d' }}>
                Continue with {selected.symbol} →
              </button>
            </>
          )}

          {/* STEP 2 — Show address & QR */}
          {step === 'pay' && (
            <>
              <div className="flex justify-center mb-4">
                <div className="rounded-xl p-3 bg-white">
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img
                    src={`https://api.qrserver.com/v1/create-qr-code/?size=150x150&data=${selected.address}`}
                    alt={`${selected.symbol} QR`}
                    width={150} height={150}
                    className="rounded-lg"
                  />
                </div>
              </div>

              <div className="rounded-xl p-3 mb-3 flex items-center gap-3" style={{ background: '#060810', border: `1px solid ${G.border}` }}>
                <span style={{ fontFamily: 'monospace', fontSize: 10, color: '#8a9ab0', wordBreak: 'break-all', flex: 1 }}>
                  {selected.address}
                </span>
                <button onClick={() => copy(selected.address)}
                  className="shrink-0 text-xs px-3 py-1.5 rounded-lg font-bold transition-all"
                  style={{ background: copied ? 'rgba(0,229,160,0.15)' : `${selected.color}20`, color: copied ? '#00e5a0' : selected.color }}>
                  {copied ? '✓' : 'Copy'}
                </button>
              </div>

              <div className="rounded-xl p-3 mb-4 flex justify-between items-center"
                style={{ background: `${selected.color}10`, border: `1px solid ${selected.color}30` }}>
                <span className="text-slate-400 text-sm">Indicative amount only</span>
                <span style={{ color: selected.color, fontFamily: 'monospace', fontWeight: 700 }}>
                  {amountForPrice(selected, SOVEREIGN_PRICE_USD)} {selected.symbol}
                </span>
              </div>

              <button onClick={() => setStep('confirm')}
                className="w-full py-3 rounded-xl font-bold text-sm transition-all mb-3"
                style={{ background: `linear-gradient(135deg, ${G.gold}, ${G.goldL})`, color: '#07070d' }}>
                I&apos;ve Sent the Payment →
              </button>
              <button onClick={() => setStep('select')} className="w-full text-slate-500 text-sm hover:text-slate-300 transition-colors">
                ← Change coin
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
              <button onClick={() => setStep('pay')} className="w-full text-slate-500 text-sm hover:text-slate-300 transition-colors">
                ← Back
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
              10 ASSETS LISTED · MANUAL REVIEW REQUIRED · NO AUTOMATIC KEY ISSUANCE
            </p>
          </div>
        )}
      </div>
    </div>
  );
}
