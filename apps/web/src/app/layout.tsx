'use client';

import React, { useEffect, useState } from 'react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import {
  Activity,
  Gauge,
  LogOut,
  MapPin,
  ShieldCheck,
  Sparkles,
  UserCircle2,
  X,
} from 'lucide-react';
import { SupportChatWidget } from '@/components/SupportChatWidget';
import {
  DEMO_ADMIN_EMAIL_HINT,
  apiFetch,
  clearAdminSession,
  getAdminSession,
  loginWithPassword,
  setAdminSession,
  type AdminSession,
  type HealthResponse,
} from '@/lib/api';
import './globals.css';

export default function RootLayout({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();
  const [health, setHealth] = useState<HealthResponse | null>(null);
  const [session, setSession] = useState<AdminSession | null>(null);
  const [showLogin, setShowLogin] = useState(false);
  const [email, setEmail] = useState(DEMO_ADMIN_EMAIL_HINT || '');
  const [password, setPassword] = useState('');
  const [loginError, setLoginError] = useState<string | null>(null);
  const [loggingIn, setLoggingIn] = useState(false);

  useEffect(() => {
    setSession(getAdminSession());
    const syncAuth = () => setSession(getAdminSession());
    const openModal = () => setShowLogin(true);
    window.addEventListener('tomato-auth-changed', syncAuth);
    window.addEventListener('tomato-open-login', openModal);
    return () => {
      window.removeEventListener('tomato-auth-changed', syncAuth);
      window.removeEventListener('tomato-open-login', openModal);
    };
  }, []);

  useEffect(() => {
    let active = true;
    const pollHealth = async () => {
      try {
        const res = await apiFetch<HealthResponse>('/health');
        if (active) setHealth(res);
      } catch {
        if (active) setHealth(null);
      }
    };
    void pollHealth();
    const id = setInterval(() => void pollHealth(), 10_000);
    return () => {
      active = false;
      clearInterval(id);
    };
  }, []);

  async function handleLogin(e: React.FormEvent) {
    e.preventDefault();
    setLoggingIn(true);
    setLoginError(null);
    try {
      const nextSession = await loginWithPassword(email.trim(), password);
      setAdminSession(nextSession);
      setSession(nextSession);
      setPassword('');
      setShowLogin(false);
    } catch (err) {
      setLoginError(err instanceof Error ? err.message : 'Sign in failed. Please check your details.');
    } finally {
      setLoggingIn(false);
    }
  }

  const navItems = [
    { href: '/', label: 'Live Map', icon: Activity },
    { href: '/rescue', label: 'Food Rescue', icon: Sparkles },
    { href: '/simulator', label: 'Rush Demo', icon: Gauge },
  ];

  return (
    <html lang="en">
      <head>
        <title>Tomato Live — Fast Food Delivery &amp; Live Tracking</title>
        <meta
          name="description"
          content="Order fresh food with instant rider matching, live delivery tracking, discounted surplus meals, and 24/7 help."
        />
        <link rel="preconnect" href="https://fonts.googleapis.com" />
        <link rel="preconnect" href="https://fonts.gstatic.com" crossOrigin="anonymous" />
        <link
          rel="stylesheet"
          href="https://fonts.googleapis.com/css2?family=JetBrains+Mono:wght@400;500;600;700&family=Poppins:wght@400;500;600;700;800&display=swap"
        />
      </head>
      <body className="flex min-h-screen flex-col bg-white text-[#03081F]">
        {/* Top Announcement Strip */}
        <div className="mx-auto w-full max-w-7xl px-4">
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-b-[12px] border border-t-0 border-black/10 bg-[#FAFAFA] pl-4 pr-0 text-xs">
            <div className="flex flex-wrap items-center gap-4 py-2">
              <span className="flex items-center gap-1.5 font-medium text-[#03081F]">
                <span className="text-sm">🍽️</span>
                <span>
                  Hot meals delivered in minutes ·{' '}
                  <span className="font-bold text-[#FC8A06] underline">
                    One dedicated rider per order
                  </span>
                </span>
              </span>
              <span className="hidden items-center gap-1.5 text-neutral-600 md:inline-flex">
                <MapPin className="h-3.5 w-3.5 text-[#03081F]" />
                Delivering across Bengaluru
              </span>
            </div>

            {/* Right Emerald Service Badge */}
            <div className="flex items-stretch overflow-hidden rounded-br-[12px] bg-[#028643] text-white">
              <div className="flex items-center gap-2 border-r border-white/25 px-3.5 py-2 text-[11px] font-semibold">
                <span
                  className={`h-2 w-2 rounded-full ${
                    health?.status === 'ok'
                      ? 'bg-emerald-200 shadow-[0_0_8px_#ffffff]'
                      : 'bg-rose-400'
                  }`}
                />
                {health?.status === 'ok' ? 'Open & Delivering' : 'Reconnecting'}
              </div>
              <div className="hidden items-center px-3.5 py-2 text-[11px] font-medium sm:flex">
                Bengaluru
              </div>
            </div>
          </div>
        </div>

        {/* Main Navigation Bar */}
        <header className="sticky top-0 z-40 border-b border-black/5 bg-white/95 backdrop-blur">
          <div className="mx-auto flex max-w-7xl flex-wrap items-center justify-between gap-4 px-4 py-3.5">
            <Link href="/" className="flex items-center gap-1.5">
              <span className="text-2xl font-extrabold tracking-tight text-[#03081F]">
                Tomato
              </span>
              <span className="rounded-[4px] bg-[#FC8A06] px-1.5 py-0.5 text-[11px] font-bold uppercase tracking-wider text-white">
                .LIVE
              </span>
            </Link>

            <nav className="flex flex-wrap items-center gap-1.5">
              {navItems.map((item) => {
                const active = pathname === item.href;
                const Icon = item.icon;
                return (
                  <Link
                    key={item.href}
                    href={item.href}
                    className={`inline-flex items-center gap-1.5 rounded-[120px] px-4 py-2 text-xs font-medium transition ${
                      active
                        ? 'bg-[#FC8A06] font-semibold text-white shadow-sm'
                        : 'text-[#03081F] hover:bg-[#F5F5F5]'
                    }`}
                  >
                    <Icon className="h-3.5 w-3.5" />
                    {item.label}
                  </Link>
                );
              })}
            </nav>

            <div className="flex items-center gap-2">
              {session ? (
                <div className="flex items-center gap-2">
                  <span className="inline-flex items-center gap-1.5 rounded-[120px] border border-[#028643]/25 bg-[#028643]/10 px-3.5 py-2 text-[11px] font-semibold text-[#028643]">
                    <ShieldCheck className="h-3.5 w-3.5" />
                    Signed in: {session.user.name || session.user.email}
                  </span>
                  <button
                    type="button"
                    onClick={() => clearAdminSession()}
                    className="inline-flex items-center gap-1 rounded-[120px] border border-black/15 bg-white px-3.5 py-2 text-xs font-medium text-[#03081F] transition hover:bg-[#F5F5F5]"
                  >
                    <LogOut className="h-3.5 w-3.5" />
                    Sign out
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  onClick={() => setShowLogin(true)}
                  className="inline-flex items-center gap-2 rounded-[120px] bg-[#03081F] px-5 py-2.5 text-xs font-semibold text-white shadow-sm transition hover:bg-[#0d1640]"
                >
                  <UserCircle2 className="h-4 w-4 text-[#FC8A06]" />
                  Manager Sign In
                </button>
              )}
            </div>
          </div>
        </header>

        <main className="mx-auto w-full max-w-7xl flex-1 px-4 py-6">{children}</main>

        {/* Plain-English Two-Tier Footer */}
        <footer className="mt-12 border-t border-black/10 bg-[#D9D9D9]/45">
          <div className="mx-auto grid max-w-7xl grid-cols-1 gap-8 px-4 py-10 md:grid-cols-12">
            <div className="md:col-span-5 space-y-3">
              <div className="flex items-center gap-1.5">
                <span className="text-2xl font-extrabold tracking-tight text-[#03081F]">
                  Tomato
                </span>
                <span className="rounded-[4px] bg-[#FC8A06] px-1.5 py-0.5 text-[11px] font-bold uppercase tracking-wider text-white">
                  .LIVE
                </span>
              </div>
              <p className="max-w-sm text-xs leading-relaxed text-neutral-600">
                Fresh restaurant meals delivered fast with live rider maps, reliable arrival
                estimates, and discounted surplus food saved before going to waste.
              </p>
              <div className="flex flex-wrap gap-2 pt-1">
                {[
                  'Live Rider Map',
                  'Reliable Arrival Times',
                  'Zero Food Waste',
                  '24/7 Order Help',
                ].map((tag) => (
                  <span
                    key={tag}
                    className="rounded-[120px] border border-black/10 bg-white px-3 py-1 text-[10px] font-medium text-[#03081F]"
                  >
                    {tag}
                  </span>
                ))}
              </div>
            </div>

            <div className="md:col-span-4 space-y-2 text-xs">
              <h3 className="font-bold text-[#03081F]">Explore</h3>
              <ul className="space-y-1.5 text-neutral-600">
                <li>
                  <Link href="/" className="underline decoration-black/20 hover:text-[#FC8A06]">
                    Live Delivery Map
                  </Link>
                </li>
                <li>
                  <Link
                    href="/rescue"
                    className="underline decoration-black/20 hover:text-[#FC8A06]"
                  >
                    Food Rescue Deals Nearby
                  </Link>
                </li>
                <li>
                  <Link
                    href="/simulator"
                    className="underline decoration-black/20 hover:text-[#FC8A06]"
                  >
                    Busy Hour Delivery Demo
                  </Link>
                </li>
              </ul>
            </div>

            <div className="md:col-span-3 space-y-2 text-xs">
              <h3 className="font-bold text-[#03081F]">Promise</h3>
              <ul className="space-y-1.5 text-neutral-600">
                <li>Closest free rider matched quickly</li>
                <li>Live arrival time updates on your screen</li>
                <li>Hot meals rescued instead of wasted</li>
              </ul>
            </div>
          </div>

          <div className="bg-[#03081F] py-4 text-xs text-white">
            <div className="mx-auto flex max-w-7xl flex-wrap items-center justify-between gap-2 px-4">
              <span>Tomato Live · Fresh Local Delivery</span>
              <span className="text-white/75">
                One Rider Per Order · Live Delivery Map · Zero Food Waste
              </span>
            </div>
          </div>
        </footer>

        {/* Global Bottom-Right Floating Help Chat */}
        <SupportChatWidget />

        {/* Manager Sign-In Modal */}
        {showLogin && (
          <div className="fixed inset-0 z-[1200] flex items-center justify-center bg-[#03081F]/70 p-4 backdrop-blur-sm">
            <div className="w-full max-w-sm rounded-[12px] border border-black/10 bg-white p-6 shadow-2xl">
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-2">
                  <span className="flex h-8 w-8 items-center justify-center rounded-full bg-[#FC8A06] text-white">
                    <ShieldCheck className="h-4 w-4" />
                  </span>
                  <h2 className="text-sm font-bold text-[#03081F]">Manager Sign In</h2>
                </div>
                <button
                  type="button"
                  onClick={() => setShowLogin(false)}
                  className="rounded-full p-1 text-neutral-400 hover:bg-[#F5F5F5] hover:text-[#03081F]"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>

              <p className="mt-2 text-xs text-neutral-600">
                Sign in with your manager account to view all active orders and riders across the
                city map.
                {DEMO_ADMIN_EMAIL_HINT ? (
                  <span className="mt-1 block text-[11px] font-medium text-[#028643]">
                    Demo email: {DEMO_ADMIN_EMAIL_HINT}
                  </span>
                ) : null}
              </p>

              <form onSubmit={(e) => void handleLogin(e)} className="mt-4 space-y-3">
                <div>
                  <label className="block text-[11px] font-semibold text-[#03081F]">
                    Email Address
                  </label>
                  <input
                    type="email"
                    required
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    placeholder="admin@tomato.live"
                    className="mt-1 w-full rounded-[120px] border border-black/15 bg-[#FAFAFA] px-4 py-2 text-xs text-[#03081F] focus:border-[#FC8A06] focus:bg-white focus:outline-none"
                  />
                </div>
                <div>
                  <label className="block text-[11px] font-semibold text-[#03081F]">Password</label>
                  <input
                    type="password"
                    required
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    placeholder="••••••••"
                    className="mt-1 w-full rounded-[120px] border border-black/15 bg-[#FAFAFA] px-4 py-2 text-xs text-[#03081F] focus:border-[#FC8A06] focus:bg-white focus:outline-none"
                  />
                </div>

                {loginError && (
                  <div className="rounded-[12px] border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-700">
                    {loginError}
                  </div>
                )}

                <button
                  type="submit"
                  disabled={loggingIn}
                  className="w-full rounded-[120px] bg-[#FC8A06] py-2.5 text-xs font-bold text-white shadow-sm transition hover:bg-[#e57c04] disabled:opacity-50"
                >
                  {loggingIn ? 'Signing in...' : 'Sign In'}
                </button>
              </form>
            </div>
          </div>
        )}
      </body>
    </html>
  );
}
