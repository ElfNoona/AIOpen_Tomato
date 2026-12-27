'use client';

import React, { useEffect, useMemo, useState } from 'react';
import dynamic from 'next/dynamic';
import Link from 'next/link';
import {
  CheckCircle2,
  Gauge,
  KeyRound,
  Navigation,
  RefreshCw,
  ShieldCheck,
  Sparkles,
} from 'lucide-react';
import { InvariantBar } from '@/components/InvariantBar';
import { OrderFeed } from '@/components/OrderFeed';
import type { MapPointPin, MapRescuePin, MapRiderPin, MapRouteLine } from '@/components/LiveMap';
import {
  apiFetch,
  getAdminSession,
  type AdminSession,
  type OpsSnapshot,
} from '@/lib/api';

const LiveMap = dynamic(() => import('@/components/LiveMap'), {
  ssr: false,
  loading: () => (
    <div className="flex h-[450px] items-center justify-center rounded-[12px] border border-black/10 bg-[#FBFBFB] text-xs text-neutral-500">
      Loading delivery map...
    </div>
  ),
});

export default function OpsCenterPage() {
  const [session, setSession] = useState<AdminSession | null>(null);
  const [snapshot, setSnapshot] = useState<OpsSnapshot | null>(null);
  const [selectedOrderId, setSelectedOrderId] = useState<string | null>(null);
  const [showRescueRing, setShowRescueRing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setSession(getAdminSession());
    const sync = () => setSession(getAdminSession());
    window.addEventListener('tomato-auth-changed', sync);
    return () => window.removeEventListener('tomato-auth-changed', sync);
  }, []);

  useEffect(() => {
    if (!session || session.user.role !== 'admin') {
      setSnapshot(null);
      return;
    }

    let active = true;
    const poll = async () => {
      try {
        const data = await apiFetch<OpsSnapshot>('/api/ops/snapshot', {
          token: session.token,
        });
        if (active) {
          setSnapshot(data);
          setError(null);
        }
      } catch (err) {
        if (active) {
          setError(err instanceof Error ? err.message : 'Could not load live city map right now');
        }
      }
    };

    void poll();
    const id = setInterval(() => void poll(), 2000);
    return () => {
      active = false;
      clearInterval(id);
    };
  }, [session]);

  const mapProps = useMemo(() => {
    if (!snapshot) {
      return {
        riders: [] as MapRiderPin[],
        restaurants: [] as MapPointPin[],
        dropoffs: [] as MapPointPin[],
        routes: [] as MapRouteLine[],
        rescues: [] as MapRescuePin[],
        rescueRingCenter: null as { lat: number; lng: number } | null,
      };
    }

    const riders: MapRiderPin[] = snapshot.riders
      .filter((r) => r.lat !== null && r.lng !== null)
      .map((r) => ({
        id: r.id,
        lat: r.lat!,
        lng: r.lng!,
        state: !r.online
          ? 'offline'
          : r.carrying_rescue
            ? 'rescue'
            : r.active_orders > 0
              ? 'assigned'
              : 'idle',
        active_orders: r.active_orders,
        capacity: r.capacity,
      }));

    const restMap = new Map<string, MapPointPin>();
    const dropoffs: MapPointPin[] = [];
    const routes: MapRouteLine[] = [];

    for (const o of snapshot.orders) {
      if (!restMap.has(o.restaurant_id)) {
        restMap.set(o.restaurant_id, {
          id: o.restaurant_id,
          lat: o.pickup.lat,
          lng: o.pickup.lng,
          label: o.restaurant_name,
        });
      }

      const isActive = o.status === 'READY' || o.status === 'PICKED_UP';
      const isSelected = selectedOrderId === o.id;
      if (isActive || isSelected) {
        dropoffs.push({
          id: o.id,
          lat: o.effective_dropoff.lat,
          lng: o.effective_dropoff.lng,
          label: `Order #${o.id.slice(0, 8)}`,
          isRescueOverride: o.rescue_outcome === 'CLAIMED',
        });

        const assignedRider = o.assigned_rider_id
          ? riders.find((r) => r.id === o.assigned_rider_id)
          : undefined;
        if (assignedRider) {
          routes.push({
            id: o.id,
            from: { lat: assignedRider.lat, lng: assignedRider.lng },
            to: o.status === 'READY' ? o.pickup : o.effective_dropoff,
            color: o.rescue_outcome === 'CLAIMED' ? '#fc8a06' : isSelected ? '#e11d48' : '#028643',
            dashed: o.status === 'READY',
          });
        }
      }
    }

    const activeRescues = snapshot.rescues.filter((r) => r.status === 'RESCUABLE');
    const rescues: MapRescuePin[] = activeRescues.map((r) => ({
      id: r.id,
      order_id: r.order_id,
      lat: r.lat,
      lng: r.lng,
      dietary_type: r.dietary_type,
      current_price: r.current_price,
      status: r.status,
    }));

    const rescueRingCenter =
      showRescueRing && activeRescues[0]
        ? { lat: activeRescues[0].lat, lng: activeRescues[0].lng }
        : null;

    return {
      riders,
      restaurants: [...restMap.values()],
      dropoffs,
      routes,
      rescues,
      rescueRingCenter,
    };
  }, [snapshot, selectedOrderId, showRescueRing]);

  return (
    <div className="space-y-6">
      {/* Hero Banner */}
      <section className="relative overflow-hidden rounded-[12px] bg-[#03081F] p-6 text-white shadow-[5px_5px_20px_rgba(3,8,31,0.16)] md:p-8">
        <div
          aria-hidden
          className="pointer-events-none absolute -bottom-10 right-0 hidden h-[330px] w-[48%] rounded-tl-[220px] bg-[#FC8A06] lg:block"
        />

        <div className="relative z-10 grid grid-cols-1 items-center gap-8 lg:grid-cols-12">
          <div className="space-y-4 lg:col-span-7">
            <span className="inline-flex items-center gap-1.5 rounded-[120px] bg-white/10 px-3 py-1 text-[11px] font-medium text-[#FC8A06]">
              <ShieldCheck className="h-3.5 w-3.5" />
              Fast, Reliable Local Food Delivery
            </span>

            <h1 className="text-3xl font-bold leading-tight tracking-tight sm:text-4xl">
              Feast Without Friction,{' '}
              <span className="text-[#FC8A06]">Delivered on Time</span>
            </h1>

            <p className="max-w-xl text-xs leading-relaxed text-white/75 sm:text-sm">
              As soon as a kitchen finishes cooking your food, we match it with the closest free
              rider in seconds. Follow your rider live on the map with a real-time arrival countdown.
            </p>

            <div className="flex flex-wrap items-center gap-2.5 pt-1">
              {!session || session.user.role !== 'admin' ? (
                <button
                  type="button"
                  onClick={() => window.dispatchEvent(new Event('tomato-open-login'))}
                  className="inline-flex items-center gap-2 rounded-[120px] bg-[#FC8A06] px-5 py-2.5 text-xs font-bold text-white shadow-sm transition hover:bg-[#e57c04]"
                >
                  <KeyRound className="h-3.5 w-3.5" />
                  Manager Sign In for Live Map
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => setShowRescueRing((v) => !v)}
                  className={`inline-flex items-center gap-1.5 rounded-[120px] px-5 py-2.5 text-xs font-bold transition ${
                    showRescueRing
                      ? 'bg-[#028643] text-white'
                      : 'bg-[#FC8A06] text-white hover:bg-[#e57c04]'
                  }`}
                >
                  <Sparkles className="h-3.5 w-3.5" />
                  {showRescueRing ? 'Hide 3 km Deal Zone' : 'Show 3 km Deal Zone'}
                </button>
              )}

              <Link
                href="/rescue"
                className="inline-flex items-center gap-1.5 rounded-[120px] border border-white/25 bg-white/10 px-4 py-2.5 text-xs font-semibold text-white transition hover:bg-white/20"
              >
                <Sparkles className="h-3.5 w-3.5 text-[#FC8A06]" />
                Browse Food Rescue
              </Link>
              <Link
                href="/simulator"
                className="inline-flex items-center gap-1.5 rounded-[120px] border border-white/25 bg-white/10 px-4 py-2.5 text-xs font-semibold text-white transition hover:bg-white/20"
              >
                <Gauge className="h-3.5 w-3.5 text-[#FC8A06]" />
                Try Rush Demo
              </Link>
            </div>
          </div>

          {/* 1-2-3 Order Step Cards */}
          <div className="space-y-3 lg:col-span-5">
            {[
              {
                num: '1',
                title: "We've Received Your Order!",
                sub: 'Payment confirmed and sent straight to the kitchen',
                badge: 'PAID',
              },
              {
                num: '2',
                title: 'Closest Rider Offered!',
                sub: 'Nearby free rider has 30 seconds to accept before we ask the next',
                badge: 'MATCHED',
              },
              {
                num: '3',
                title: "Your Rider's On The Way!",
                sub: 'Live street updates every 5 seconds with exact arrival time',
                badge: 'LIVE',
              },
            ].map((card, i) => (
              <div
                key={card.num}
                className={`relative rounded-[12px] bg-[#F8F8F8] px-4 py-3 text-[#03081F] shadow-[5px_5px_14px_rgba(0,0,0,0.22)] transition ${
                  i === 1 ? 'lg:translate-x-5' : i === 2 ? 'lg:translate-x-2' : ''
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2.5">
                    <span className="flex h-6 w-6 items-center justify-center rounded-full bg-[#FC8A06] font-mono text-[11px] font-bold text-white">
                      {card.num}
                    </span>
                    <span className="text-xs font-bold">{card.title}</span>
                  </div>
                  <span className="rounded-[120px] bg-[#028643]/15 px-2 py-0.5 text-[9px] font-bold text-[#028643]">
                    {card.badge}
                  </span>
                </div>
                <p className="mt-1 pl-8 text-[11px] text-neutral-600">{card.sub}</p>
              </div>
            ))}
          </div>
        </div>
      </section>

      {!session || session.user.role !== 'admin' ? (
        <>
          {/* Orange Highlights Strip */}
          <section className="grid grid-cols-2 divide-y divide-white/25 overflow-hidden rounded-[12px] bg-[#FC8A06] text-white shadow-[5px_5px_14px_rgba(252,138,6,0.22)] sm:grid-cols-4 sm:divide-x sm:divide-y-0">
            {[
              { stat: '50,000+', label: 'Daily Orders Supported' },
              { stat: '5 sec', label: 'Map Location Updates' },
              { stat: '30 sec', label: 'Rider Response Window' },
              { stat: '0', label: 'Mix-Ups or Double Bookings' },
            ].map((item) => (
              <div key={item.label} className="px-5 py-5 text-center">
                <div className="font-mono text-3xl font-extrabold tracking-tight">
                  {item.stat}
                </div>
                <div className="mt-1 text-xs font-semibold text-white/90">{item.label}</div>
              </div>
            ))}
          </section>

          {/* Plain-English Action Cards */}
          <section className="grid grid-cols-1 gap-4 md:grid-cols-3">
            <div className="bg-tile-grid rounded-[12px] border border-black/10 p-5 shadow-[4px_4px_12px_rgba(0,0,0,0.04)]">
              <span className="inline-flex h-8 w-8 items-center justify-center rounded-full bg-[#03081F] text-white">
                <ShieldCheck className="h-4 w-4 text-[#FC8A06]" />
              </span>
              <h2 className="mt-3 text-sm font-bold text-[#03081F]">
                1. Manager City Map
              </h2>
              <p className="mt-1 text-xs leading-relaxed text-neutral-600">
                Sign in as a manager to see every active order, waiting rider, and delivery route
                across the entire city in real time.
              </p>
              <button
                type="button"
                onClick={() => window.dispatchEvent(new Event('tomato-open-login'))}
                className="mt-4 inline-flex items-center gap-1.5 rounded-[120px] bg-[#03081F] px-4 py-2 text-xs font-semibold text-white hover:bg-[#FC8A06]"
              >
                <KeyRound className="h-3.5 w-3.5" />
                Sign In Now
              </button>
            </div>

            <div className="bg-tile-grid rounded-[12px] border border-black/10 p-5 shadow-[4px_4px_12px_rgba(0,0,0,0.04)]">
              <span className="inline-flex h-8 w-8 items-center justify-center rounded-full bg-[#FC8A06] text-white">
                <Sparkles className="h-4 w-4" />
              </span>
              <h2 className="mt-3 text-sm font-bold text-[#03081F]">
                2. Food Rescue Deals
              </h2>
              <p className="mt-1 text-xs leading-relaxed text-neutral-600">
                Save fresh hot meals from cancelled deliveries near you at up to 70% off before
                they go to waste.
              </p>
              <Link
                href="/rescue"
                className="mt-4 inline-flex items-center gap-1.5 rounded-[120px] bg-[#FC8A06] px-4 py-2 text-xs font-bold text-white hover:bg-[#e57c04]"
              >
                Open Food Rescue
              </Link>
            </div>

            <div className="bg-tile-grid rounded-[12px] border border-black/10 p-5 shadow-[4px_4px_12px_rgba(0,0,0,0.04)]">
              <span className="inline-flex h-8 w-8 items-center justify-center rounded-full bg-[#028643] text-white">
                <Navigation className="h-4 w-4" />
              </span>
              <h2 className="mt-3 text-sm font-bold text-[#03081F]">
                3. Busy Hour Rush Demo
              </h2>
              <p className="mt-1 text-xs leading-relaxed text-neutral-600">
                Start a live rush of sample orders and moving riders, then click any order to watch
                it travel on the map and chat with Help.
              </p>
              <Link
                href="/simulator"
                className="mt-4 inline-flex items-center gap-1.5 rounded-[120px] bg-[#028643] px-4 py-2 text-xs font-bold text-white hover:bg-[#026f37]"
              >
                Start Rush Demo
              </Link>
            </div>
          </section>
        </>
      ) : (
        <>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2">
              <CheckCircle2 className="h-4 w-4 text-[#028643]" />
              <span className="text-xs font-semibold text-[#03081F]">
                Live City Overview — Updating automatically every 2 seconds
              </span>
            </div>
            {snapshot && (
              <span className="inline-flex items-center gap-1.5 rounded-[120px] border border-black/10 bg-[#FAFAFA] px-3 py-1 font-mono text-[11px] font-medium text-[#03081F]">
                <RefreshCw className="h-3 w-3 text-[#028643]" />
                Updated {new Date(snapshot.timestamp).toLocaleTimeString()}
              </span>
            )}
          </div>

          {error && (
            <div className="rounded-[12px] border border-rose-200 bg-rose-50 px-4 py-2.5 text-xs font-medium text-rose-700">
              {error}
            </div>
          )}

          <InvariantBar snapshot={snapshot} />

          <div className="grid grid-cols-1 gap-5 lg:grid-cols-12">
            <div className="space-y-2.5 lg:col-span-7">
              <LiveMap
                riders={mapProps.riders}
                restaurants={mapProps.restaurants}
                dropoffs={mapProps.dropoffs}
                routes={mapProps.routes}
                rescues={mapProps.rescues}
                rescueRingCenter={mapProps.rescueRingCenter}
                onOrderSelect={(id) => setSelectedOrderId(id)}
                heightClass="h-[450px]"
              />
              <div className="flex flex-wrap items-center gap-4 rounded-[12px] border border-black/10 bg-[#FAFAFA] px-3.5 py-2 text-[11px] font-medium text-[#03081F]">
                <span className="inline-flex items-center gap-1.5">
                  <span className="h-2.5 w-2.5 rounded-full bg-[#03081F]" /> Available Rider
                </span>
                <span className="inline-flex items-center gap-1.5">
                  <span className="h-2.5 w-2.5 rounded-full bg-[#028643]" /> Delivering Order
                </span>
                <span className="inline-flex items-center gap-1.5">
                  <span className="h-2.5 w-2.5 rounded-full bg-[#FC8A06]" /> Food Rescue Deal
                </span>
                <span className="inline-flex items-center gap-1.5">
                  <span className="h-2.5 w-2.5 rounded-full bg-rose-600" /> Restaurant
                </span>
                <span className="inline-flex items-center gap-1.5">
                  <span className="h-2.5 w-2.5 rounded-full bg-blue-600" /> Customer Drop-Off
                </span>
              </div>
            </div>

            <div className="lg:col-span-5">
              <OrderFeed
                orders={snapshot?.orders ?? []}
                pendingOffers={snapshot?.pending_offers ?? []}
                waitingCount={snapshot?.counts.waiting_for_rider ?? snapshot?.counts.ready}
                onlineRiders={snapshot?.counts.online_riders ?? 0}
                selectedOrderId={selectedOrderId}
                onSelectOrder={(id) => setSelectedOrderId(id)}
              />
            </div>
          </div>
        </>
      )}
    </div>
  );
}
