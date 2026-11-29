import type { Metadata, Viewport } from 'next';
import { Analytics } from '@vercel/analytics/next';
import { SpeedInsights } from '@vercel/speed-insights/next';
import './globals.css';
import { ToastProvider } from '@/components/Toast';
import { ThemeProvider } from '@/lib/theme';
import ConfigBanner from '@/components/ConfigBanner';
import { AuthProvider } from '@/app/context/AuthContext';
import { siteUrlForMetadata } from '@/lib/env';

const SITE_URL = siteUrlForMetadata();

export const metadata: Metadata = {
  metadataBase: new URL(SITE_URL),
  title: 'Lex Aureon | Constitutional AI Governance',
  description: 'State-space control system for language generation. Constitutional AI governance powered by the Aureonics framework.',
  openGraph: {
    title: 'Lex Aureon — Govern AI. Ensure Trust. Defend Truth.',
    description: 'Constitutional AI governance. Real-time CBF control, Lyapunov stability, cryptographic audit receipts.',
    images: [{ url: '/logo.png', width: 1080, height: 1080 }],
    url: SITE_URL,
    type: 'website',
  },
  twitter: {
    card: 'summary_large_image',
    title: 'Lex Aureon — Constitutional AI Governance',
    description: 'C+R+S=1. Every AI output governed, audited, proven.',
    images: ['/logo.png'],
  },
};

export const viewport: Viewport = {
  width: 'device-width',
  initialScale: 1,
  // Pinch-zoom is allowed (up to 5x) for readability — important on mobile,
  // and required for accessibility. Do not disable user scaling.
  maximumScale: 5,
  userScalable: true,
  // fix (2026-07-25) — VIRTUAL KEYBOARD PUSHED THE CHAT HEADER OFF-SCREEN.
  // dvh/svh/lvh do not shrink when the virtual keyboard opens (only for
  // dynamic UA chrome), so the chat shell's h-[100dvh] stayed full-height
  // with the keyboard overlaying the composer, and the browser scrolled the
  // visual viewport to chase the caret — carrying the sticky header out of
  // view with it. resizes-content makes the LAYOUT viewport shrink too, so
  // 100dvh resolves to the above-keyboard area instead.
  //
  // Android only. iOS Safari ignores interactive-widget and keeps
  // resizes-visual semantics — iOS is handled by the visualViewport listener
  // driving --lex-vvh in app/chat/page.tsx. Neither fix alone covers both
  // platforms; both are required.
  interactiveWidget: 'resizes-content',
  // Match the mobile browser chrome to the near-black theme.
  themeColor: '#07070d',
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" className="scroll-smooth" suppressHydrationWarning>
      <body className="antialiased min-h-screen flex flex-col overflow-x-hidden">
        <ThemeProvider>
          <ToastProvider>
            <AuthProvider>
              <ConfigBanner />
              {children}
            </AuthProvider>
          </ToastProvider>
        </ThemeProvider>
        <Analytics />
        <SpeedInsights />
      </body>
    </html>
  );
}
