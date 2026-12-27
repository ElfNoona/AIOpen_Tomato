'use client';

import React, { useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { ArrowUpRight, Clock, ShoppingBag, Sparkles } from 'lucide-react';
import type { OpsOrder, OpsPendingOffer } from '@/lib/api';

interface OrderFeedProps {
  orders: OpsOrder[];
  pendingOffers: OpsPendingOffer[];
  waitingCount?: number;
  onlineRiders?: number;
  selectedOrderId: string | null;
  onSelectOrder: (orderId: string) => void;
}

const STATUS_DISPLAY: Record<string, { label: string; style: string }> = {
  PLACED: { label: 'Placed', style: 'bg-neutral-100 text-[#03081F] border-neutral-300' },
  ACCEPTED: { label: 'Cooking', style: 'bg-sky-50 text-sky-700 border-sky-200' },
  READY: { label: 'Ready', style: 'bg-[#FC8A06]/15 text-[#b45d00] border-[#FC8A06]/40' },
  PICKED_UP: { label: 'On the Way', style: 'bg-indigo-50 text-indigo-700 border-indigo-200' },
  DELIVERED: { label: 'Delivered', style: 'bg-[#028643]/15 text-[#028643] border-[#028643]/30' },
  CANCELLED: { label: 'Cancelled', style: 'bg-rose-50 text-rose-700 border-rose-200' },
};

export function OrderFeed({
  orders,
  pendingOffers,
  waitingCount,
  onlineRiders = 0,
  selectedOrderId,
  onSelectOrder,
}: OrderFeedProps) {
  const [tab, setTab] = useState<'orders' | 'offers'>('orders');
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    const id = setInterval(() => setNowMs(Date.now()), 250);
    return () => clearInterval(id);
  }, []);

  const queuedReadyOrders = useMemo(() => {
    const offeredOrderIds = new Set(pendingOffers.map((p) => p.order_id));
    return orders.filter(
      (o) => o.status === 'READY' && !o.assigned_rider_id && !offeredOrderIds.has(o.id),
    );
  }, [orders, pendingOffers]);

  const totalWaitingDisplay = waitingCount ?? pendingOffers.length + queuedReadyOrders.length;

  return (
    <div className="flex h-[450px] flex-col overflow-hidden rounded-[12px] border border-[#BCBCBC] bg-[#FBFBFB] shadow-[5px_5px_14px_0px_rgba(0,0,0,0.08)]">
      {/* Header */}
      <div className="flex items-center justify-between bg-[#028643] px-4 py-3.5 text-white">
        <div className="flex items-center gap-2">
          <ShoppingBag className="h-5 w-5" />
          <h2 className="text-sm font-bold tracking-tight">Recent Orders</h2>
        </div>
        <span className="rounded-[120px] bg-white/20 px-2.5 py-0.5 text-[10px] font-semibold">
          Updating live
        </span>
      </div>

      {/* Tabs */}
      <div className="flex items-center gap-2 border-b border-black/10 bg-white px-3 py-2.5">
        <button
          type="button"
          onClick={() => setTab('orders')}
          className={`flex-1 rounded-[120px] px-3 py-1.5 text-xs font-semibold transition ${
            tab === 'orders'
              ? 'bg-[#03081F] text-white'
              : 'bg-[#F5F5F5] text-[#03081F] hover:bg-neutral-200'
          }`}
        >
          All Orders ({orders.length})
        </button>
        <button
          type="button"
          onClick={() => setTab('offers')}
          className={`inline-flex flex-1 items-center justify-center gap-1.5 rounded-[120px] px-3 py-1.5 text-xs font-semibold transition ${
            tab === 'offers'
              ? 'bg-[#FC8A06] text-white'
              : 'bg-[#F5F5F5] text-[#03081F] hover:bg-neutral-200'
          }`}
        >
          <Clock className="h-3.5 w-3.5" />
          Finding Rider ({totalWaitingDisplay})
        </button>
      </div>

      <div className="flex-1 space-y-2 overflow-y-auto p-3">
        {tab === 'orders' ? (
          orders.length === 0 ? (
            <div className="flex h-full items-center justify-center text-center text-xs text-neutral-500">
              No orders yet. Start a Rush Demo or create a Food Rescue deal to see orders here.
            </div>
          ) : (
            orders.map((order, idx) => {
              const isSelected = selectedOrderId === order.id;
              const statusDisplay = STATUS_DISPLAY[order.status] ?? {
                label: order.status,
                style: 'bg-neutral-100 text-[#03081F] border-neutral-300',
              };
              return (
                <div
                  key={order.id}
                  onClick={() => onSelectOrder(order.id)}
                  className={`cursor-pointer rounded-[12px] border p-3 transition ${
                    isSelected
                      ? 'border-[#FC8A06] bg-white shadow-[0_4px_12px_rgba(252,138,6,0.16)]'
                      : idx % 2 === 0
                        ? 'border-black/10 bg-white hover:border-[#03081F]/30'
                        : 'border-black/10 bg-[#F5F5F5]/75 hover:border-[#03081F]/30'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex min-w-0 items-center gap-2">
                      <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-[#FC8A06] font-mono text-[10px] font-bold text-white">
                        {idx + 1}
                      </span>
                      <span className="font-mono text-xs font-bold text-[#03081F]">
                        #{order.id.slice(0, 8)}
                      </span>
                      <span
                        className={`rounded-[120px] border px-2 py-0.5 text-[10px] font-semibold ${statusDisplay.style}`}
                      >
                        {statusDisplay.label}
                      </span>
                      {order.rescue_outcome === 'CLAIMED' && (
                        <span className="inline-flex items-center gap-1 rounded-[120px] bg-[#FC8A06] px-2 py-0.5 text-[9px] font-semibold text-white">
                          <Sparkles className="h-2.5 w-2.5" />
                          Rescued
                        </span>
                      )}
                    </div>

                    <Link
                      href={`/track/${order.id}`}
                      onClick={(e) => e.stopPropagation()}
                      className="inline-flex shrink-0 items-center gap-0.5 rounded-[120px] bg-[#03081F] px-2.5 py-1 text-[10px] font-semibold text-white hover:bg-[#FC8A06]"
                    >
                      Follow
                      <ArrowUpRight className="h-3 w-3" />
                    </Link>
                  </div>

                  <div className="mt-2 flex items-center justify-between text-[11px] text-neutral-600">
                    <span className="truncate font-medium">{order.restaurant_name}</span>
                    <div className="flex items-center gap-2 font-mono">
                      <span
                        className={
                          order.payment_status === 'PAID'
                            ? 'font-semibold text-[#028643]'
                            : 'font-semibold text-[#FC8A06]'
                        }
                      >
                        {order.payment_status === 'PAID' ? 'Paid' : 'Unpaid'}
                      </span>
                      <span className="font-bold text-[#03081F]">₹{order.total}</span>
                    </div>
                  </div>
                </div>
              );
            })
          )
        ) : pendingOffers.length === 0 && queuedReadyOrders.length === 0 ? (
          <div className="flex h-full items-center justify-center text-center text-xs text-neutral-500">
            No orders are waiting for a rider right now.
          </div>
        ) : (
          <>
            {pendingOffers.map((offer) => {
              const remainingMs = Math.max(0, new Date(offer.expires_at).getTime() - nowMs);
              const remainingSec = (remainingMs / 1000).toFixed(1);
              const pct = Math.min(100, Math.max(0, (remainingMs / 30_000) * 100));
              return (
                <div
                  key={offer.id}
                  className="rounded-[12px] border border-[#FC8A06]/30 bg-white p-3 shadow-xs"
                >
                  <div className="flex items-center justify-between font-mono text-xs">
                    <span className="font-semibold text-[#03081F]">
                      Order #{offer.order_id.slice(0, 8)} → Rider #{offer.rider_id.slice(0, 6)}
                    </span>
                    <span className="rounded-full bg-[#FC8A06] px-2 py-0.5 text-[10px] font-bold text-white">
                      {remainingSec}s left
                    </span>
                  </div>
                  <div className="mt-1 flex items-center justify-between text-[11px] text-neutral-500">
                    <span>Try #{offer.attempt}</span>
                    <span>Waiting for rider to accept</span>
                  </div>
                  <div className="mt-2 h-2 w-full overflow-hidden rounded-full bg-neutral-200">
                    <div
                      className="h-full bg-[#FC8A06] transition-all duration-200"
                      style={{ width: `${pct}%` }}
                    />
                  </div>
                </div>
              );
            })}

            {queuedReadyOrders.map((order) => (
              <div
                key={order.id}
                onClick={() => onSelectOrder(order.id)}
                className="cursor-pointer rounded-[12px] border border-black/10 bg-white p-3 transition hover:border-[#FC8A06]"
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <span className="font-mono text-xs font-bold text-[#03081F]">
                      Order #{order.id.slice(0, 8)}
                    </span>
                    <span className="rounded-[120px] bg-neutral-100 px-2 py-0.5 text-[10px] font-semibold text-neutral-700">
                      In Queue
                    </span>
                  </div>
                  <Link
                    href={`/track/${order.id}`}
                    onClick={(e) => e.stopPropagation()}
                    className="inline-flex items-center gap-0.5 rounded-[120px] bg-[#03081F] px-2.5 py-1 text-[10px] font-semibold text-white hover:bg-[#FC8A06]"
                  >
                    Follow
                    <ArrowUpRight className="h-3 w-3" />
                  </Link>
                </div>
                <p className="mt-1 text-[11px] text-neutral-600">
                  {onlineRiders === 0
                    ? 'No riders online — waiting for a rider to come online'
                    : 'All nearby riders are full — waiting for the next free rider'}
                </p>
              </div>
            ))}
          </>
        )}
      </div>
    </div>
  );
}
