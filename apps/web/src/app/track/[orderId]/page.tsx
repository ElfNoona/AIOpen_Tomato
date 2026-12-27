'use client';

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import dynamic from 'next/dynamic';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import {
  AlertTriangle,
  ArrowUpRight,
  Ban,
  CheckCircle2,
  Clock,
  Lock,
  MessageCircle,
  Navigation,
  Radio,
  Receipt,
  Sparkles,
} from 'lucide-react';
import type { OrderStatus } from '@tomato/shared';
import {
  API_BASE_URL,
  ApiClientError,
  apiFetch,
  getOrderToken,
  openSupportWidget,
  saveOrderToken,
  type OrderDetailResponse,
  type OrderTrackEvent,
} from '@/lib/api';
import { useEventSource } from '@/lib/sse';

const LiveMap = dynamic(() => import('@/components/LiveMap'), {
  ssr: false,
  loading: () => (
    <div className="flex h-[400px] items-center justify-center rounded-[12px] border border-black/10 bg-[#FBFBFB] text-xs text-neutral-500">
      Loading delivery map...
    </div>
  ),
});

const STEPS: Array<{ status: OrderStatus; label: string }> = [
  { status: 'PLACED', label: 'Order Placed' },
  { status: 'ACCEPTED', label: 'Cooking' },
  { status: 'READY', label: 'Ready' },
  { status: 'PICKED_UP', label: 'On the Way' },
  { status: 'DELIVERED', label: 'Delivered' },
];

const STATUS_NAMES: Record<string, string> = {
  PLACED: 'Order Placed',
  ACCEPTED: 'Kitchen Cooking',
  READY: 'Ready for Pickup',
  PICKED_UP: 'Rider on the Way',
  DELIVERED: 'Delivered',
  CANCELLED: 'Cancelled',
};

const ROLE_NAMES: Record<string, string> = {
  customer: 'Customer',
  restaurant: 'Restaurant',
  rider: 'Rider',
  admin: 'Manager',
  system: 'Dispatch',
};

export default function TrackOrderPage() {
  const params = useParams<{ orderId: string }>();
  const orderId = params.orderId;

  const [token, setToken] = useState<string | null>(null);
  const [roleLabel, setRoleLabel] = useState<string>('');
  const [manualToken, setManualToken] = useState('');
  const [order, setOrder] = useState<OrderDetailResponse | null>(null);
  const [liveState, setLiveState] = useState<OrderTrackEvent | null>(null);
  const [error, setError] = useState<{ status: number; message: string } | null>(null);
  const [actionBusy, setActionBusy] = useState(false);
  const [actionBanner, setActionBanner] = useState<{
    type: 'ok' | 'err';
    text: string;
    showRescueLink?: boolean;
  } | null>(null);

  useEffect(() => {
    const stored = getOrderToken(orderId);
    if (stored) {
      setToken(stored.token);
      setRoleLabel(stored.roleLabel);
    }
  }, [orderId]);

  const loadOrder = useCallback(async () => {
    if (!token) return;
    try {
      const res = await apiFetch<OrderDetailResponse>(`/api/orders/${orderId}`, { token });
      setOrder(res);
      setError(null);
    } catch (err) {
      if (err instanceof ApiClientError) {
        setError({ status: err.status, message: err.message });
      } else {
        setError({ status: 500, message: 'Could not load this order right now' });
      }
    }
  }, [orderId, token]);

  useEffect(() => {
    void loadOrder();
  }, [loadOrder]);

  const sseUrl = useMemo(() => {
    if (!token || order?.redacted) return null;
    return `${API_BASE_URL}/api/orders/${orderId}/track?token=${encodeURIComponent(token)}`;
  }, [orderId, token, order?.redacted]);

  const { connectionState } = useEventSource<OrderTrackEvent>(sseUrl, {
    onEvent: (evt) => {
      setLiveState(evt);
    },
  });

  const currentStatus = liveState?.status ?? order?.status ?? 'PLACED';
  const currentDropoff = liveState?.dropoff ?? order?.dropoff ?? null;
  const riderLoc = liveState?.rider_location ?? null;
  const rescueStatus = liveState?.rescue?.status ?? order?.rescue_outcome ?? null;

  const canCancelPrePickup =
    currentStatus === 'PLACED' || currentStatus === 'ACCEPTED' || currentStatus === 'READY';
  const canSendToRescue =
    currentStatus === 'PICKED_UP' && !rescueStatus;

  async function handlePrePickupCancel() {
    if (!token || actionBusy) return;
    setActionBusy(true);
    setActionBanner(null);
    try {
      await apiFetch(`/api/orders/${orderId}/status`, {
        method: 'POST',
        token,
        body: JSON.stringify({
          status: 'CANCELLED',
          reason: 'Cancelled from order screen',
        }),
      });
      await loadOrder();
      setActionBanner({
        type: 'ok',
        text: 'Order cancelled. Because the rider had not picked up the meal yet, it stays with the kitchen rather than entering Food Rescue.',
      });
    } catch (err) {
      setActionBanner({
        type: 'err',
        text: err instanceof Error ? err.message : 'Could not cancel this order',
      });
    } finally {
      setActionBusy(false);
    }
  }

  async function handleCancelToRescue() {
    if (!token || actionBusy) return;
    setActionBusy(true);
    setActionBanner(null);
    try {
      await apiFetch(`/api/orders/${orderId}/rescue`, {
        method: 'POST',
        token,
      });
      await loadOrder();
      setActionBanner({
        type: 'ok',
        text: 'Order cancelled mid-delivery and listed in the Food Rescue pool! Neighbors within 3 km can now claim it at a discount.',
        showRescueLink: true,
      });
    } catch (err) {
      setActionBanner({
        type: 'err',
        text: err instanceof Error ? err.message : 'Could not send this order to Food Rescue',
      });
    } finally {
      setActionBusy(false);
    }
  }

  return (
    <div className="space-y-6">
      {/* Dark Navy Order Header */}
      <section className="flex flex-wrap items-center justify-between gap-4 rounded-[12px] bg-[#03081F] p-6 text-white shadow-[5px_5px_18px_rgba(3,8,31,0.16)]">
        <div className="space-y-1.5">
          <div className="flex flex-wrap items-center gap-2.5">
            <h1 className="font-mono text-2xl font-extrabold tracking-tight">
              Order #{orderId.slice(0, 8)}
            </h1>
            <span className="rounded-[120px] bg-[#FC8A06] px-3 py-1 text-xs font-bold text-white">
              {STATUS_NAMES[currentStatus] ?? currentStatus}
            </span>
            {rescueStatus === 'RESCUABLE' && (
              <Link
                href="/rescue"
                className="inline-flex items-center gap-1 rounded-[120px] bg-[#028643] px-3 py-1 text-xs font-bold text-white hover:bg-[#026f37]"
              >
                <Sparkles className="h-3 w-3" />
                In Food Rescue Pool
              </Link>
            )}
            {rescueStatus === 'CLAIMED' && (
              <span className="inline-flex items-center gap-1 rounded-[120px] bg-[#028643] px-3 py-1 text-xs font-bold text-white">
                <Sparkles className="h-3 w-3" />
                Rescued Meal Rerouted
              </span>
            )}
          </div>
          <p className="text-xs text-white/75">
            Watch your rider move on the map with live arrival updates.
            {roleLabel === 'admin' ? ' Signed in as Manager.' : ''}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          <span className="inline-flex items-center gap-1.5 rounded-[120px] bg-white/10 px-3.5 py-2 text-xs font-semibold text-white">
            <Radio
              className={`h-3.5 w-3.5 ${
                connectionState === 'open' ? 'text-emerald-400' : 'text-[#FC8A06]'
              }`}
            />
            {connectionState === 'open' ? 'Live Updates On' : 'Connecting...'}
          </span>
          <button
            type="button"
            onClick={() =>
              openSupportWidget({ orderId, question: 'Where is my food right now?' })
            }
            className="inline-flex items-center gap-1.5 rounded-[120px] bg-[#FC8A06] px-4 py-2 text-xs font-bold text-white transition hover:bg-[#e57c04]"
          >
            <MessageCircle className="h-3.5 w-3.5" />
            Ask Help Chat
          </button>
        </div>
      </section>

      {actionBanner && (
        <div
          className={`flex flex-wrap items-center justify-between gap-3 rounded-[12px] border px-4 py-3 text-xs font-medium ${
            actionBanner.type === 'ok'
              ? 'border-[#028643]/30 bg-[#028643]/10 text-[#028643]'
              : 'border-rose-300 bg-rose-50 text-rose-700'
          }`}
        >
          <div className="flex items-center gap-2">
            {actionBanner.type === 'ok' ? (
              <CheckCircle2 className="h-4 w-4 shrink-0" />
            ) : (
              <AlertTriangle className="h-4 w-4 shrink-0" />
            )}
            <span>{actionBanner.text}</span>
          </div>
          {actionBanner.showRescueLink && (
            <Link
              href="/rescue"
              className="inline-flex items-center gap-1 rounded-[120px] bg-[#028643] px-3.5 py-1.5 text-xs font-bold text-white hover:bg-[#026f37]"
            >
              Open Food Rescue
              <ArrowUpRight className="h-3.5 w-3.5" />
            </Link>
          )}
        </div>
      )}

      {!token ? (
        <div className="rounded-[12px] border border-black/10 bg-white p-6 shadow-[4px_4px_12px_rgba(0,0,0,0.06)]">
          <div className="flex items-center gap-2 text-sm font-bold text-[#03081F]">
            <Lock className="h-4 w-4 text-[#FC8A06]" />
            Sign In Required to View This Order
          </div>
          <p className="mt-1.5 text-xs text-neutral-600">
            To protect customer privacy, only the person who placed or claimed the order, the
            kitchen, the rider, or a manager can open live tracking. Sign in above or open an order
            you created in Food Rescue or Rush Demo.
          </p>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              if (!manualToken.trim()) return;
              saveOrderToken(orderId, manualToken.trim(), 'customer');
              setToken(manualToken.trim());
            }}
            className="mt-4 flex gap-2"
          >
            <input
              type="text"
              value={manualToken}
              onChange={(e) => setManualToken(e.target.value)}
              placeholder="Or paste your order pass code here..."
              className="flex-1 rounded-[120px] border border-black/15 bg-[#FAFAFA] px-4 py-2 text-xs text-[#03081F] focus:border-[#FC8A06] focus:bg-white focus:outline-none"
            />
            <button
              type="submit"
              className="rounded-[120px] bg-[#FC8A06] px-5 py-2 text-xs font-bold text-white hover:bg-[#e57c04]"
            >
              View Order
            </button>
          </form>
        </div>
      ) : order?.redacted || error?.status === 403 ? (
        <div className="rounded-[12px] border border-[#FC8A06]/40 bg-[#FC8A06]/10 p-6">
          <div className="flex items-center gap-2 text-sm font-bold text-[#03081F]">
            <Lock className="h-4 w-4 text-[#FC8A06]" />
            Privacy Protected — Meal Rescued by Another Neighbor
          </div>
          <p className="mt-1.5 text-xs text-neutral-700">
            This meal was claimed through Food Rescue, so live rider directions are now shared only
            with the new buyer.
          </p>
          {order?.estimated_refund !== undefined && (
            <div className="mt-3 text-xs font-bold text-[#028643]">
              Your estimated refund: ₹{order.estimated_refund}
            </div>
          )}
        </div>
      ) : error ? (
        <div className="rounded-[12px] border border-rose-200 bg-rose-50 p-4 text-xs font-medium text-rose-700">
          {error.message}
        </div>
      ) : (
        <>
          {/* 5-Step Progress Strip */}
          <div className="grid grid-cols-2 gap-2 rounded-[12px] border border-black/10 bg-[#FAFAFA] p-3 sm:grid-cols-5">
            {STEPS.map((step, idx) => {
              const currentIdx = STEPS.findIndex((s) => s.status === currentStatus);
              const reached = currentStatus !== 'CANCELLED' && currentIdx >= idx;
              const isCurrent = currentStatus === step.status;
              return (
                <div
                  key={step.status}
                  className={`flex items-center justify-center gap-1.5 rounded-[120px] border px-3 py-2 text-[11px] font-bold transition ${
                    isCurrent
                      ? 'border-[#FC8A06] bg-[#FC8A06] text-white shadow-sm'
                      : reached
                        ? 'border-[#028643]/30 bg-[#028643] text-white'
                        : 'border-black/10 bg-white text-neutral-400'
                  }`}
                >
                  {reached && <CheckCircle2 className="h-3.5 w-3.5" />}
                  {step.label}
                </div>
              );
            })}
          </div>

          {/* 3 Metric Cards */}
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
            <div className="rounded-[12px] border border-black/10 bg-white p-4 shadow-[4px_4px_12px_rgba(0,0,0,0.05)]">
              <div className="flex items-center gap-1.5 text-xs font-medium text-neutral-500">
                <Clock className="h-4 w-4 text-[#FC8A06]" />
                Estimated Arrival
              </div>
              <div className="mt-1.5 font-mono text-2xl font-extrabold text-[#03081F]">
                {currentStatus === 'CANCELLED'
                  ? '—'
                  : currentStatus === 'DELIVERED'
                    ? 'Arrived'
                    : liveState?.eta_minutes !== null && liveState?.eta_minutes !== undefined
                      ? `${liveState.eta_minutes} min`
                      : 'Calculating...'}
              </div>
            </div>

            <div className="rounded-[12px] border border-black/10 bg-white p-4 shadow-[4px_4px_12px_rgba(0,0,0,0.05)]">
              <div className="flex items-center gap-1.5 text-xs font-medium text-neutral-500">
                <Navigation className="h-4 w-4 text-[#028643]" />
                Distance Away
              </div>
              <div className="mt-1.5 font-mono text-2xl font-extrabold text-[#03081F]">
                {currentStatus === 'CANCELLED' || currentStatus === 'DELIVERED'
                  ? '—'
                  : liveState?.distance_meters !== null && liveState?.distance_meters !== undefined
                    ? `${(liveState.distance_meters / 1000).toFixed(2)} km`
                    : '—'}
              </div>
            </div>

            <div className="rounded-[12px] border border-black/10 bg-white p-4 shadow-[4px_4px_12px_rgba(0,0,0,0.05)]">
              <div className="text-xs font-medium text-neutral-500">Order Total &amp; Payment</div>
              <div className="mt-1.5 flex items-baseline gap-2.5 font-mono">
                <span className="text-2xl font-extrabold text-[#03081F]">₹{order?.total ?? 0}</span>
                <span className="rounded-[120px] bg-[#028643]/15 px-2.5 py-0.5 text-[11px] font-bold text-[#028643]">
                  {order?.payment_status === 'PAID' ? 'Paid' : 'Pending'}
                </span>
              </div>
            </div>
          </div>

          <div className="grid grid-cols-1 gap-5 lg:grid-cols-12">
            <div className="lg:col-span-7">
              <LiveMap
                center={riderLoc ?? currentDropoff ?? { lat: 12.9716, lng: 77.5946 }}
                zoom={14}
                riders={
                  riderLoc && (liveState?.rider_id || order?.assigned_rider_id)
                    ? [
                        {
                          id: liveState?.rider_id ?? order!.assigned_rider_id!,
                          lat: riderLoc.lat,
                          lng: riderLoc.lng,
                          state: order?.rescue_outcome === 'CLAIMED' ? 'rescue' : 'assigned',
                        },
                      ]
                    : []
                }
                dropoffs={
                  currentDropoff
                    ? [
                        {
                          id: orderId,
                          lat: currentDropoff.lat,
                          lng: currentDropoff.lng,
                          label:
                            order?.rescue_outcome === 'CLAIMED'
                              ? 'Your Rescue Drop-Off'
                              : 'Delivery Address',
                          isRescueOverride: order?.rescue_outcome === 'CLAIMED',
                        },
                      ]
                    : []
                }
                routes={
                  riderLoc && currentDropoff
                    ? [
                        {
                          id: orderId,
                          from: riderLoc,
                          to: currentDropoff,
                          color: order?.rescue_outcome === 'CLAIMED' ? '#fc8a06' : '#028643',
                        },
                      ]
                    : []
                }
                heightClass="h-[400px]"
              />
            </div>

            {/* Order Summary & Actions Card */}
            <div className="flex h-[400px] flex-col overflow-hidden rounded-[12px] border border-black/10 bg-white shadow-[5px_5px_14px_rgba(0,0,0,0.06)] lg:col-span-5">
              <div className="flex items-center justify-between bg-[#03081F] px-4 py-3.5 text-white">
                <div className="flex items-center gap-2 text-xs font-bold">
                  <Receipt className="h-4 w-4 text-[#FC8A06]" />
                  Order Summary &amp; Actions
                </div>
                <span className="text-[11px] text-white/75">
                  {order?.items?.length ?? 0} items
                </span>
              </div>

              <div className="flex-1 space-y-4 overflow-y-auto p-4">
                {order?.items && order.items.length > 0 && (
                  <div className="space-y-1.5">
                    <h3 className="text-[11px] font-bold uppercase tracking-wider text-neutral-500">
                      What You Ordered
                    </h3>
                    <div className="divide-y divide-black/5 rounded-[10px] border border-black/10 bg-[#FBFBFB] px-3 py-1.5">
                      {order.items.map((it, idx) => (
                        <div
                          key={idx}
                          className="flex items-center justify-between py-1.5 text-xs"
                        >
                          <span className="font-medium text-[#03081F]">
                            {it.quantity ?? it.qty ?? 1}x {it.name ?? it.title ?? 'Item'}
                          </span>
                          {it.price !== undefined && (
                            <span className="font-mono font-semibold text-neutral-600">
                              ₹{it.price}
                            </span>
                          )}
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                <div className="space-y-1.5">
                  <h3 className="text-[11px] font-bold uppercase tracking-wider text-neutral-500">
                    Timeline
                  </h3>
                  {order?.history && order.history.length > 0 ? (
                    <div className="space-y-2">
                      {order.history.map((h) => (
                        <div
                          key={h.id}
                          className="flex items-center justify-between rounded-[10px] border border-black/10 bg-[#FAFAFA] px-3 py-2 text-xs"
                        >
                          <div>
                            <span className="font-bold text-[#03081F]">
                              {STATUS_NAMES[h.to_status] ?? h.to_status}
                            </span>
                            {h.actor_role && (
                              <span className="ml-2 text-[11px] text-neutral-500">
                                · {ROLE_NAMES[h.actor_role] ?? h.actor_role}
                              </span>
                            )}
                          </div>
                          <span className="font-mono text-[10px] text-neutral-500">
                            {new Date(h.created_at).toLocaleTimeString()}
                          </span>
                        </div>
                      ))}
                    </div>
                  ) : (
                    <div className="text-xs text-neutral-500">No updates yet.</div>
                  )}
                </div>
              </div>

              <div className="space-y-2 border-t border-black/10 bg-[#FAFAFA] p-3.5">
                {canCancelPrePickup && (
                  <button
                    type="button"
                    disabled={actionBusy}
                    onClick={() => void handlePrePickupCancel()}
                    className="inline-flex w-full items-center justify-center gap-2 rounded-[120px] bg-rose-600 px-4 py-2.5 text-xs font-bold text-white transition hover:bg-rose-700 disabled:opacity-50"
                  >
                    <Ban className="h-4 w-4" />
                    {actionBusy ? 'Cancelling Order...' : 'Cancel Order (Before Pickup)'}
                  </button>
                )}

                {canSendToRescue && (
                  <button
                    type="button"
                    disabled={actionBusy}
                    onClick={() => void handleCancelToRescue()}
                    className="inline-flex w-full items-center justify-center gap-2 rounded-[120px] bg-[#FC8A06] px-4 py-2.5 text-xs font-bold text-white transition hover:bg-[#e57c04] disabled:opacity-50"
                  >
                    <Sparkles className="h-4 w-4" />
                    {actionBusy
                      ? 'Sending to Food Rescue...'
                      : 'Cancel & Send to Food Rescue Pool'}
                  </button>
                )}

                {rescueStatus === 'RESCUABLE' && (
                  <Link
                    href="/rescue"
                    className="inline-flex w-full items-center justify-center gap-2 rounded-[120px] bg-[#FC8A06] px-4 py-2.5 text-xs font-bold text-white transition hover:bg-[#e57c04]"
                  >
                    <Sparkles className="h-4 w-4" />
                    Listed in Food Rescue — View Deals →
                  </Link>
                )}

                {currentStatus === 'DELIVERED' && (
                  <div className="text-center text-[11px] font-medium text-neutral-500">
                    This order has already been delivered and cannot be cancelled.
                  </div>
                )}

                <button
                  type="button"
                  onClick={() =>
                    openSupportWidget({ orderId, question: 'Why is my delivery delayed?' })
                  }
                  className="inline-flex w-full items-center justify-center gap-2 rounded-[120px] bg-[#028643] px-4 py-2.5 text-xs font-bold text-white transition hover:bg-[#026f37]"
                >
                  <MessageCircle className="h-4 w-4" />
                  Need Help? Open Help Chat
                </button>
              </div>
            </div>
          </div>
        </>
      )}
    </div>
  );
}
