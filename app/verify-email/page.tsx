'use client';

import Link from 'next/link';
import { useEffect, useRef, useState } from 'react';

type VerificationResult = {
  error?: string;
  continuationUrl?: string | null;
  user?: { email?: string; name?: string };
};

export default function VerifyEmailPage() {
  const [token, setToken] = useState('');
  const [continuation, setContinuation] = useState('');
  const [continuationSig, setContinuationSig] = useState('');
  const [status, setStatus] = useState<'loading-link' | 'ready' | 'loading' | 'done' | 'error'>('loading-link');
  const [message, setMessage] = useState('Preparing your secure verification link…');
  const [email, setEmail] = useState('');
  const [destination, setDestination] = useState('');
  const resumed = useRef(false);

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const verificationToken = params.get('token') ?? '';
    setToken(verificationToken);
    setContinuation(params.get('continue') ?? '');
    setContinuationSig(params.get('continue_sig') ?? '');
    if (verificationToken) {
      setStatus('ready');
      setMessage('Confirm your email address to activate your Lex workspace.');
    } else {
      setStatus('error');
      setMessage('This verification link is incomplete. Request a fresh link or sign in if you have already verified your email.');
    }
  }, []);

  useEffect(() => {
    if (status !== 'done' || !destination || resumed.current) return;
    resumed.current = true;
    const timer = window.setTimeout(() => window.location.assign(destination), 1200);
    return () => window.clearTimeout(timer);
  }, [status, destination]);

  const verify = async () => {
    if (!token) return;
    setStatus('loading');
    setMessage('Verifying your email and activating your workspace…');
    try {
      const response = await fetch('/api/auth/verify', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token, continuation, continuation_sig: continuationSig }),
      });
      const result = await response.json() as VerificationResult;
      if (!response.ok) throw new Error(result.error ?? 'Verification failed.');
      setEmail(result.user?.email ?? '');
      setDestination(result.continuationUrl ?? '');
      setStatus('done');
      setMessage(result.continuationUrl
        ? 'Your email is verified. Your Lex account is active. Continue to finish connecting ChatGPT.'
        : 'Your email is verified and your Lex account is active. Open your developer dashboard to manage API keys and usage.');
    } catch (error) {
      setStatus('error');
      setMessage(error instanceof Error ? error.message : 'Verification failed. Please try again.');
    }
  };

  const dashboardHref = '/keys';

  return (
    <main className="relative flex min-h-screen items-center justify-center overflow-hidden bg-[#090b11] px-4 py-10 text-slate-100">
      <div className="pointer-events-none absolute -right-24 -top-24 h-80 w-80 rounded-full border border-[#c9a84c]/10" />
      <div className="pointer-events-none absolute -bottom-40 -left-24 h-96 w-96 rounded-full border border-[#c9a84c]/10" />
      <section className="relative w-full max-w-xl rounded-3xl border border-white/10 bg-[#11131b] p-6 shadow-2xl shadow-black/30 sm:p-9">
        <Link href="/" className="mb-8 inline-flex items-center gap-3 text-sm text-slate-300 transition hover:text-white">
          <span className="flex h-10 w-10 items-center justify-center rounded-xl border border-[#c9a84c]/30 bg-[#c9a84c]/10 text-lg font-semibold text-[#e8c96d]">L</span>
          <span><span className="block font-semibold tracking-wide text-white">LEX AUREON</span><span className="block text-xs text-slate-500">Identity · Tenant · Governance</span></span>
        </Link>

        <div className="mb-5 flex h-14 w-14 items-center justify-center rounded-2xl border border-[#c9a84c]/25 bg-[#c9a84c]/10 text-2xl text-[#e8c96d]" aria-hidden="true">
          {status === 'done' ? '✓' : status === 'error' ? '!' : '✉'}
        </div>

        <p className="text-xs font-semibold uppercase tracking-[0.18em] text-[#e8c96d]">Account verification</p>
        <h1 className="mt-2 text-2xl font-semibold tracking-tight text-white sm:text-3xl">
          {status === 'done' ? 'Your workspace is activated' : status === 'error' ? 'Verification needs attention' : 'Verify your Lex Aureon account'}
        </h1>
        <p className="mt-3 text-sm leading-6 text-slate-400" role={status === 'error' ? 'alert' : 'status'}>{message}</p>

        {email && <p className="mt-4 rounded-xl border border-white/[0.08] bg-black/20 px-4 py-3 text-sm text-slate-300">Verified account: <strong className="break-all text-white">{email}</strong></p>}

        {status === 'ready' && <button disabled={!token} onClick={verify} className="mt-7 min-h-12 w-full rounded-xl bg-[#d7b45a] px-5 py-3 text-sm font-semibold text-[#17140c] transition hover:bg-[#e8c96d] disabled:opacity-50">Verify email and activate workspace</button>}
        {status === 'loading' && <div className="mt-7 rounded-xl border border-white/10 bg-black/20 px-4 py-4 text-sm text-slate-300" role="status">Verifying securely…</div>}

        {status === 'done' && (
          <div className="mt-7 space-y-3">
            {destination ? (
              <a href={destination} className="flex min-h-12 w-full items-center justify-center rounded-xl bg-[#d7b45a] px-5 py-3 text-sm font-semibold text-[#17140c] transition hover:bg-[#e8c96d]">Resume ChatGPT connection →</a>
            ) : (
              <a href={dashboardHref} className="flex min-h-12 w-full items-center justify-center rounded-xl bg-[#d7b45a] px-5 py-3 text-sm font-semibold text-[#17140c] transition hover:bg-[#e8c96d]">Open developer dashboard →</a>
            )}
            <p className="text-center text-xs leading-5 text-slate-500">{destination ? 'You’ll return to the connection flow automatically. After you approve, Lex creates and binds the MCP connection key to this workspace; no manual key setup is needed.' : 'Your dashboard contains your workspace ID, API keys, key usage and revocation controls.'}</p>
            <Link href="/" className="flex min-h-11 w-full items-center justify-center rounded-xl border border-white/10 px-5 py-3 text-sm font-medium text-slate-300 transition hover:border-white/20 hover:text-white">Return to Lex homepage</Link>
          </div>
        )}

        {status === 'error' && (
          <div className="mt-7 space-y-3">
            <a href={dashboardHref} className="flex min-h-12 w-full items-center justify-center rounded-xl bg-[#d7b45a] px-5 py-3 text-sm font-semibold text-[#17140c] transition hover:bg-[#e8c96d]">Go to dashboard / sign in →</a>
            <Link href="/" className="flex min-h-11 w-full items-center justify-center rounded-xl border border-white/10 px-5 py-3 text-sm font-medium text-slate-300 transition hover:border-white/20 hover:text-white">Return to Lex homepage</Link>
          </div>
        )}

        <p className="mt-8 border-t border-white/[0.07] pt-5 text-xs leading-5 text-slate-600">For security, verification links are single-use and expire after 30 minutes. For a ChatGPT connection, Lex creates and binds its MCP key after you approve the connection.</p>
      </section>
    </main>
  );
}
