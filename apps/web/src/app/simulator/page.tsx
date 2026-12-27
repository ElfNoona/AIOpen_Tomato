'use client';

import React, { useMemo, useRef, useState } from 'react';
import dynamic from 'next/dynamic';
import Link from 'next/link';
import { ArrowUpRight, Gauge, Play, Square, Terminal } from 'lucide-react';
import type { MapRiderPin } from '@/components/LiveMap';
import { apiFetch, saveOrderToken } from '@/lib/api';

const LiveMap = dynamic(() => import('@/components/LiveMap'), {
  ssr: false,
  loading: () => (
    <div className="flex h-[360px] items-center justify-center rounded-[12px] border border-black/10 bg-[#FBFBFB] text-xs text-neutral-500">
      Loading delivery map...
    </div>
  ),
});

interface SimStats {
  created: number;
  ready: number;
  assigned: number;
  delivered: number;
  ignored: number;
  doubleAssign: number;
  capViolations: number;
  rateLimited429: number;
  p50Ms: number;
  p95Ms: number;
}

const SIM_STATUS_LABEL: Record<string, string> = {
  READY: 'Preparing',
  DELIVERED: 'Delivered',
};

export default function SimulatorPage() {
  const [ordersCount, setOrdersCount] = useState(20);
  const [ridersCount, setRidersCount] = useState(10);
  const [capacity, setCapacity] = useState(2);
  const [durationSec, setDurationSec] = useState(15);
  const [ignoreRatePct, setIgnoreRatePct] = useState(5);
  const [running, setRunning] = useState(false);

  const [stats, setStats] = useState<SimStats>({
    created: 0,
    ready: 0,
    assigned: 0,
    delivered: 0,
    ignored: 0,
    doubleAssign: 0,
    capViolations: 0,
    rateLimited429: 0,
    p50Ms: 0,
    p95Ms: 0,
  });
  const [riderPins, setRiderPins] = useState<MapRiderPin[]>([]);
  const [spawnedOrders, setSpawnedOrders] = useState<Array<{ id: string; status: string }>>([]);
  const [logs, setLogs] = useState<string[]>([]);

  const abortRef = useRef<AbortController | null>(null);

  const addLog = (line: string) => {
    const ts = new Date().toLocaleTimeString();
    setLogs((prev) => [`[${ts}] ${line}`, ...prev].slice(0, 60));
  };

  function percentile(sorted: number[], p: number): number {
    if (sorted.length === 0) return 0;
    return Math.round(sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))]!);
  }

  async function startSimulation() {
    if (running) return;
    const ac = new AbortController();
    abortRef.current = ac;
    setRunning(true);
    setLogs([]);
    setSpawnedOrders([]);
    setStats({
      created: 0,
      ready: 0,
      assigned: 0,
      delivered: 0,
      ignored: 0,
      doubleAssign: 0,
      capViolations: 0,
      rateLimited429: 0,
      p50Ms: 0,
      p95Ms: 0,
    });

    const center = { lat: 12.9716, lng: 77.5946 };

    try {
      addLog(`Getting ${ridersCount} riders (up to ${capacity} orders each) and 6 kitchens ready...`);
      const seeded = await apiFetch<{
        riders: Array<{ id: string; token: string; capacity: number }>;
        restaurants: Array<{ id: string; token: string }>;
        customers: Array<{ id: string; token: string }>;
      }>('/api/eval/actors', {
        method: 'POST',
        body: JSON.stringify({
          riders: ridersCount,
          restaurants: 6,
          customers: 15,
          near: center,
          rider_capacity: capacity,
        }),
      });

      const riders = seeded.riders.map((r, i) => ({
        ...r,
        lat: center.lat + ((i % 6) - 3) * 0.0025,
        lng: center.lng + (Math.floor(i / 6) - 2) * 0.0025,
        activeOrders: new Map<
          string,
          { status: 'READY' | 'PICKED_UP'; pickupAt: number; deliverAt: number; restIdx: number; custIdx: number }
        >(),
      }));

      const restaurants = seeded.restaurants.map((r, i) => ({
        ...r,
        coords: {
          lat: center.lat + Math.sin(i * 1.1) * 0.009,
          lng: center.lng + Math.cos(i * 1.1) * 0.009,
        },
      }));
      const customers = seeded.customers.map((c, i) => ({
        ...c,
        dropoff: {
          lat: center.lat + Math.cos(i * 0.8) * 0.012,
          lng: center.lng + Math.sin(i * 0.8) * 0.012,
        },
      }));

      const orderReadyAt = new Map<string, number>();
      const orderMeta = new Map<string, { restIdx: number; custIdx: number; riders: Set<string> }>();
      const ignoredOffers = new Set<string>();
      const latencies: number[] = [];

      const localStats: SimStats = {
        created: 0,
        ready: 0,
        assigned: 0,
        delivered: 0,
        ignored: 0,
        doubleAssign: 0,
        capViolations: 0,
        rateLimited429: 0,
        p50Ms: 0,
        p95Ms: 0,
      };
      const syncStats = () => {
        const sorted = [...latencies].sort((a, b) => a - b);
        setStats({
          ...localStats,
          p50Ms: percentile(sorted, 50),
          p95Ms: percentile(sorted, 95),
        });
        setRiderPins(
          riders.map((r) => ({
            id: r.id,
            lat: r.lat,
            lng: r.lng,
            state: r.activeOrders.size > 0 ? 'assigned' : 'idle',
            active_orders: r.activeOrders.size,
            capacity: r.capacity,
          })),
        );
      };

      syncStats();

      let loopActive = true;
      ac.signal.addEventListener('abort', () => {
        loopActive = false;
      });

      const gpsLoop = (async () => {
        while (loopActive) {
          await Promise.all(
            riders.map(async (r, i) => {
              const first = r.activeOrders.values().next().value;
              if (first) {
                const target =
                  first.status === 'READY'
                    ? restaurants[first.restIdx]!.coords
                    : customers[first.custIdx]!.dropoff;
                r.lat = Number((r.lat + (target.lat - r.lat) * 0.35).toFixed(6));
                r.lng = Number((r.lng + (target.lng - r.lng) * 0.35).toFixed(6));
              } else {
                r.lat = Number((r.lat + Math.sin(Date.now() / 2000 + i) * 0.0004).toFixed(6));
                r.lng = Number((r.lng + Math.cos(Date.now() / 2000 + i) * 0.0004).toFixed(6));
              }
              try {
                await apiFetch(`/api/riders/${r.id}/location`, {
                  method: 'POST',
                  token: r.token,
                  body: JSON.stringify({ lat: r.lat, lng: r.lng, speed_kmh: 26 }),
                });
              } catch (err) {
                if (err instanceof Error && err.message.includes('429')) {
                  localStats.rateLimited429 += 1;
                }
              }
            }),
          );
          syncStats();
          for (let s = 0; s < 10 && loopActive; s += 1) {
            await new Promise((res) => setTimeout(res, 500));
          }
        }
      })();

      const riderLoop = (async () => {
        while (loopActive) {
          const now = Date.now();
          await Promise.all(
            riders.map(async (r) => {
              for (const [oid, act] of [...r.activeOrders.entries()]) {
                if (act.status === 'READY' && now >= act.pickupAt) {
                  try {
                    await apiFetch(`/api/orders/${oid}/status`, {
                      method: 'POST',
                      token: r.token,
                      body: JSON.stringify({ status: 'PICKED_UP' }),
                    });
                    act.status = 'PICKED_UP';
                  } catch {}
                } else if (act.status === 'PICKED_UP' && now >= act.deliverAt) {
                  try {
                    await apiFetch(`/api/orders/${oid}/status`, {
                      method: 'POST',
                      token: r.token,
                      body: JSON.stringify({ status: 'DELIVERED' }),
                    });
                    r.activeOrders.delete(oid);
                    localStats.delivered += 1;
                    setSpawnedOrders((prev) =>
                      prev.map((p) => (p.id === oid ? { ...p, status: 'DELIVERED' } : p)),
                    );
                  } catch {}
                }
              }

              if (r.activeOrders.size >= r.capacity) return;

              try {
                const offersRes = await apiFetch<{
                  offers: Array<{ offer_id: string; order_id: string; attempt?: number }>;
                }>(`/api/riders/${r.id}/offers`, { token: r.token });

                for (const offer of offersRes.offers) {
                  if (r.activeOrders.size >= r.capacity) break;
                  if (ignoredOffers.has(offer.offer_id)) continue;

                  if ((offer.attempt ?? 1) === 1 && Math.random() < ignoreRatePct / 100) {
                    ignoredOffers.add(offer.offer_id);
                    localStats.ignored += 1;
                    addLog(
                      `Rider #${r.id.slice(0, 6)} missed alert for Order #${offer.order_id.slice(0, 8)} — finding another rider after 30s`,
                    );
                    continue;
                  }

                  const acc = await apiFetch<{ active_orders: number; capacity: number }>(
                    `/api/riders/${r.id}/offers/${offer.offer_id}/accept`,
                    { method: 'POST', token: r.token },
                  );
                  if (acc.active_orders > acc.capacity) {
                    localStats.capViolations += 1;
                  }
                  const meta = orderMeta.get(offer.order_id);
                  if (meta) {
                    meta.riders.add(r.id);
                    if (meta.riders.size > 1) localStats.doubleAssign += 1;
                    const readyTs = orderReadyAt.get(offer.order_id);
                    if (readyTs) {
                      latencies.push(Date.now() - readyTs);
                      localStats.assigned += 1;
                    }
                    r.activeOrders.set(offer.order_id, {
                      status: 'READY',
                      pickupAt: Date.now() + 1800,
                      deliverAt: Date.now() + 5500,
                      restIdx: meta.restIdx,
                      custIdx: meta.custIdx,
                    });
                  }
                }
              } catch {}
            }),
          );
          syncStats();
          await new Promise((res) => setTimeout(res, 450));
        }
      })();

      const intervalMs = Math.max(80, Math.floor((durationSec * 1000) / ordersCount));
      for (let i = 0; i < ordersCount && loopActive; i += 1) {
        const custIdx = i % customers.length;
        const restIdx = i % restaurants.length;
        const cust = customers[custIdx]!;
        const rest = restaurants[restIdx]!;

        void (async () => {
          try {
            const ord = await apiFetch<{ id: string }>('/api/orders', {
              method: 'POST',
              token: cust.token,
              idempotencyKey: `web-sim-${Date.now()}-${i}`,
              body: JSON.stringify({
                restaurant_id: rest.id,
                items: [{ name: `Sample Meal #${i + 1}`, quantity: 1, price: 210 }],
                dropoff: cust.dropoff,
              }),
            });
            saveOrderToken(ord.id, cust.token, 'customer');
            localStats.created += 1;
            orderMeta.set(ord.id, { restIdx, custIdx, riders: new Set() });
            setSpawnedOrders((prev) => [{ id: ord.id, status: 'READY' }, ...prev].slice(0, 24));

            await apiFetch(`/api/demo/orders/${ord.id}/pay`, { method: 'POST' });
            await apiFetch(`/api/orders/${ord.id}/status`, {
              method: 'POST',
              token: rest.token,
              body: JSON.stringify({ status: 'ACCEPTED' }),
            });
            await apiFetch(`/api/orders/${ord.id}/status`, {
              method: 'POST',
              token: rest.token,
              body: JSON.stringify({ status: 'READY' }),
            });
            orderReadyAt.set(ord.id, Date.now());
            localStats.ready += 1;
          } catch (err) {
            if (err instanceof Error && err.message.includes('429')) {
              localStats.rateLimited429 += 1;
            }
          }
        })();

        await new Promise((res) => setTimeout(res, intervalMs));
      }

      addLog('All sample orders placed! Waiting for riders to finish deliveries...');
      const totalSlots = Math.max(1, ridersCount * capacity);
      const drainWindowMs = Math.max(45_000, Math.ceil((ordersCount / totalSlots) * 8500) + 15_000);
      const drainUntil = Date.now() + drainWindowMs;
      while (loopActive && Date.now() < drainUntil) {
        if (localStats.delivered >= localStats.ready && localStats.ready >= ordersCount) break;
        await new Promise((res) => setTimeout(res, 500));
      }

      loopActive = false;
      await Promise.allSettled([gpsLoop, riderLoop]);
      syncStats();
      addLog(
        `Finished! ${localStats.delivered} orders delivered with ${localStats.doubleAssign} mix-ups.`,
      );
    } catch (err) {
      addLog(`Error: ${err instanceof Error ? err.message : 'Something went wrong'}`);
    } finally {
      setRunning(false);
    }
  }

  const statCards = useMemo(
    () => [
      { label: 'Orders Placed / Ready', val: `${stats.created} / ${stats.ready}` },
      { label: 'Matched / Delivered', val: `${stats.assigned} / ${stats.delivered}` },
      { label: 'Order Mix-Ups', val: String(stats.doubleAssign) },
      { label: 'Overloaded Riders', val: String(stats.capViolations) },
      { label: 'Busy Slowdowns', val: String(stats.rateLimited429) },
      { label: 'Typical Match Time', val: `${stats.p50Ms} ms` },
    ],
    [stats],
  );

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4 rounded-[12px] border border-black/10 bg-[#FAFAFA] p-5 shadow-[4px_4px_12px_rgba(0,0,0,0.04)]">
        <div>
          <h1 className="flex items-center gap-2 text-2xl font-extrabold tracking-tight text-[#03081F]">
            <span className="flex h-8 w-8 items-center justify-center rounded-full bg-[#FC8A06] text-white">
              <Gauge className="h-4 w-4" />
            </span>
            Busy Hour Delivery Demo
          </h1>
          <p className="mt-1 text-xs text-neutral-600">
            Test a dinner rush right here — watch riders pick up and deliver dozens of orders on
            the map, then tap any order to follow it live.
          </p>
        </div>

        <div>
          {running ? (
            <button
              type="button"
              onClick={() => abortRef.current?.abort()}
              className="inline-flex items-center gap-2 rounded-[120px] bg-rose-600 px-5 py-2.5 text-xs font-bold text-white shadow-sm hover:bg-rose-700"
            >
              <Square className="h-3.5 w-3.5" />
              Stop Demo
            </button>
          ) : (
            <button
              type="button"
              onClick={() => void startSimulation()}
              className="inline-flex items-center gap-2 rounded-[120px] bg-[#028643] px-6 py-2.5 text-xs font-bold text-white shadow-sm transition hover:bg-[#026f37]"
            >
              <Play className="h-3.5 w-3.5" />
              Start Delivery Rush
            </button>
          )}
        </div>
      </div>

      {/* Controls Card */}
      <div className="bg-tile-grid grid grid-cols-2 gap-4 rounded-[12px] border border-black/10 p-4 sm:grid-cols-5">
        <label className="text-xs font-semibold text-[#03081F]">
          Orders ({ordersCount})
          <input
            type="range"
            min={5}
            max={60}
            value={ordersCount}
            disabled={running}
            onChange={(e) => setOrdersCount(Number(e.target.value))}
            className="mt-2 w-full accent-[#FC8A06]"
          />
        </label>
        <label className="text-xs font-semibold text-[#03081F]">
          Riders ({ridersCount})
          <input
            type="range"
            min={5}
            max={30}
            value={ridersCount}
            disabled={running}
            onChange={(e) => setRidersCount(Number(e.target.value))}
            className="mt-2 w-full accent-[#FC8A06]"
          />
        </label>
        <label className="text-xs font-semibold text-[#03081F]">
          Bags per Rider ({capacity})
          <input
            type="range"
            min={1}
            max={4}
            value={capacity}
            disabled={running}
            onChange={(e) => setCapacity(Number(e.target.value))}
            className="mt-2 w-full accent-[#028643]"
          />
        </label>
        <label className="text-xs font-semibold text-[#03081F]">
          Rush Length ({durationSec}s)
          <input
            type="range"
            min={5}
            max={45}
            value={durationSec}
            disabled={running}
            onChange={(e) => setDurationSec(Number(e.target.value))}
            className="mt-2 w-full accent-[#03081F]"
          />
        </label>
        <label className="text-xs font-semibold text-[#03081F]">
          Missed Rider Alerts ({ignoreRatePct}%)
          <input
            type="range"
            min={0}
            max={25}
            value={ignoreRatePct}
            disabled={running}
            onChange={(e) => setIgnoreRatePct(Number(e.target.value))}
            className="mt-2 w-full accent-[#FC8A06]"
          />
        </label>
      </div>

      {/* Orange Divided Stats Banner */}
      <div className="grid grid-cols-2 divide-y divide-white/25 overflow-hidden rounded-[12px] bg-[#FC8A06] text-white shadow-[5px_5px_14px_rgba(252,138,6,0.2)] sm:grid-cols-3 lg:grid-cols-6 lg:divide-x lg:divide-y-0">
        {statCards.map((c) => (
          <div key={c.label} className="px-4 py-4 text-center">
            <div className="font-mono text-xl font-extrabold tracking-tight">{c.val}</div>
            <div className="mt-1 text-[11px] font-semibold text-white/90">{c.label}</div>
          </div>
        ))}
      </div>

      <div className="grid grid-cols-1 gap-5 lg:grid-cols-12">
        <div className="lg:col-span-7">
          <LiveMap riders={riderPins} heightClass="h-[360px]" />
        </div>

        <div className="flex h-[360px] flex-col rounded-[12px] bg-[#03081F] p-4 text-white shadow-[5px_5px_14px_rgba(3,8,31,0.16)] lg:col-span-5">
          <div className="flex items-center justify-between border-b border-white/15 pb-2.5">
            <span className="inline-flex items-center gap-1.5 text-xs font-bold">
              <Terminal className="h-4 w-4 text-[#FC8A06]" />
              Recent Orders &amp; Updates
            </span>
            <span className="rounded-[120px] bg-white/10 px-2.5 py-0.5 text-[10px] font-semibold text-[#FC8A06]">
              Re-offered: {stats.ignored}
            </span>
          </div>

          {spawnedOrders.length > 0 && (
            <div className="mt-2.5 flex flex-wrap gap-1.5 border-b border-white/15 pb-2.5">
              {spawnedOrders.slice(0, 8).map((o) => (
                <Link
                  key={o.id}
                  href={`/track/${o.id}`}
                  className="inline-flex items-center gap-1 rounded-[120px] bg-white/10 px-2.5 py-1 font-mono text-[10px] font-semibold text-white transition hover:bg-[#FC8A06]"
                >
                  #{o.id.slice(0, 6)} ({SIM_STATUS_LABEL[o.status] ?? o.status})
                  <ArrowUpRight className="h-2.5 w-2.5" />
                </Link>
              ))}
            </div>
          )}

          <div className="mt-2.5 flex-1 space-y-1.5 overflow-y-auto text-[11px] text-white/80">
            {logs.length === 0 ? (
              <div className="text-white/50">Click &ldquo;Start Delivery Rush&rdquo; to begin.</div>
            ) : (
              logs.map((l, idx) => <div key={idx}>{l}</div>)
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
