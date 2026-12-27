'use client';

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import dynamic from 'next/dynamic';
import {
  AlertTriangle,
  CheckCircle2,
  Clock,
  Leaf,
  MapPin,
  Radio,
  ShieldAlert,
  Sparkles,
} from 'lucide-react';
import type { DietaryType, RescueStreamEvent } from '@tomato/shared';
import { RescueCard } from '@/components/RescueCard';
import {
  API_BASE_URL,
  ApiClientError,
  apiFetch,
  saveOrderToken,
  type ClaimRescueResult,
  type NearbyRescueListing,
} from '@/lib/api';
import { useEventSource } from '@/lib/sse';

const LiveMap = dynamic(() => import('@/components/LiveMap'), {
  ssr: false,
  loading: () => (
    <div className="flex h-[340px] items-center justify-center rounded-[12px] border border-black/10 bg-[#FBFBFB] text-xs text-neutral-500">
      Loading Food Rescue map...
    </div>
  ),
});

interface DemoCustomer {
  id: string;
  token: string;
}

const EVENT_LABELS: Record<string, string> = {
  RESCUE_LISTED: 'New Meal Listed',
  RESCUE_TRIGGERED: 'New Meal Listed',
  RESCUE_CLAIMED: 'Meal Claimed',
  RESCUE_EXPIRED: 'Deal Expired',
  RESCUE_REROUTED: 'Rider Rerouted',
};

export default function FoodRescuePage() {
  const [claimantPin, setClaimantPin] = useState({ lat: 12.9815, lng: 77.6045 });
  const [dietary, setDietary] = useState<'ALL' | DietaryType>('ALL');
  const [claimantUser, setClaimantUser] = useState<DemoCustomer | null>(null);
  const [listings, setListings] = useState<NearbyRescueListing[]>([]);
  const [selectedListing, setSelectedListing] = useState<NearbyRescueListing | null>(null);
  const [claimingId, setClaimingId] = useState<string | null>(null);
  const [claimedOrdersByListing, setClaimedOrdersByListing] = useState<Record<string, string>>({});
  const [lastOriginalDropoff, setLastOriginalDropoff] = useState<{ lat: number; lng: number } | null>(
    null,
  );
  const [demoBusy, setDemoBusy] = useState(false);
  const [banner, setBanner] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);
  const [sseFeed, setSseFeed] = useState<RescueStreamEvent[]>([]);

  const ensureClaimant = useCallback(async (): Promise<DemoCustomer> => {
    if (claimantUser) return claimantUser;
    const seeded = await apiFetch<{
      customers: Array<{ id: string; token: string }>;
    }>('/api/eval/actors', {
      method: 'POST',
      body: JSON.stringify({
        riders: 0,
        restaurants: 0,
        customers: 1,
        near: claimantPin,
      }),
    });
    const c = seeded.customers[0]!;
    setClaimantUser(c);
    return c;
  }, [claimantUser, claimantPin]);

  const refreshNearby = useCallback(
    async (userOverride?: DemoCustomer) => {
      try {
        const actor = userOverride ?? (await ensureClaimant());
        const qs = new URLSearchParams({
          lat: String(claimantPin.lat),
          lng: String(claimantPin.lng),
          ...(dietary !== 'ALL' ? { dietary } : {}),
        });
        const res = await apiFetch<{ listings: NearbyRescueListing[] }>(
          `/api/rescue/nearby?${qs.toString()}`,
          { token: actor.token },
        );
        setListings(res.listings);
      } catch (err) {
        setBanner({
          type: 'err',
          text: err instanceof Error ? err.message : 'Could not load nearby rescue meals',
        });
      }
    },
    [claimantPin, dietary, ensureClaimant],
  );

  useEffect(() => {
    void refreshNearby();
  }, [refreshNearby]);

  const streamUrl = useMemo(() => {
    const qs = new URLSearchParams();
    if (dietary !== 'ALL') qs.set('dietary', dietary);
    return `${API_BASE_URL}/api/rescue/stream?${qs.toString()}`;
  }, [dietary]);

  const { connectionState } = useEventSource<
    RescueStreamEvent | { type: 'SNAPSHOT'; listings: NearbyRescueListing[] }
  >(streamUrl, {
    onEvent: (evt) => {
      if (evt.type === 'SNAPSHOT') {
        void refreshNearby();
        return;
      }
      setSseFeed((prev) => [evt as RescueStreamEvent, ...prev].slice(0, 12));
      void refreshNearby();
    },
  });

  async function launchRescueDemo(opts: { perishable?: boolean; dietaryType?: DietaryType } = {}) {
    setDemoBusy(true);
    setBanner(null);
    try {
      const claimant = await ensureClaimant();
      const origDropoff = { lat: 12.9716, lng: 77.5946 };

      const actors = await apiFetch<{
        riders: Array<{ id: string; token: string }>;
        restaurants: Array<{ id: string; token: string }>;
        customers: Array<{ id: string; token: string }>;
      }>('/api/eval/actors', {
        method: 'POST',
        body: JSON.stringify({
          riders: 1,
          restaurants: 1,
          customers: 1,
          near: origDropoff,
          rider_capacity: 2,
        }),
      });

      const cust = actors.customers[0]!;
      const rest = actors.restaurants[0]!;
      const rider = actors.riders[0]!;

      await apiFetch(`/api/riders/${rider.id}/location`, {
        method: 'POST',
        token: rider.token,
        body: JSON.stringify({ lat: 12.976, lng: 77.599, speed_kmh: 24 }),
      });

      const order = await apiFetch<{ id: string }>('/api/orders', {
        method: 'POST',
        token: cust.token,
        idempotencyKey: `web-rescue-${Date.now()}`,
        body: JSON.stringify({
          restaurant_id: rest.id,
          items: opts.perishable
            ? [{ name: 'Belgian Chocolate Milkshake', quantity: 1, price: 220 }]
            : [
                { name: 'Smoked Paneer Bowl', quantity: 1, price: 280 },
                { name: 'Garlic Naan', quantity: 2, price: 80 },
              ],
          dropoff: origDropoff,
          dietary_type: opts.dietaryType ?? 'VEG',
        }),
      });
      saveOrderToken(order.id, cust.token, 'first_buyer');

      await apiFetch(`/api/demo/orders/${order.id}/pay`, { method: 'POST' });
      await apiFetch(`/api/orders/${order.id}/status`, {
        method: 'POST',
        token: rest.token,
        body: JSON.stringify({ status: 'ACCEPTED' }),
      });
      await apiFetch(`/api/orders/${order.id}/status`, {
        method: 'POST',
        token: rest.token,
        body: JSON.stringify({ status: 'READY' }),
      });

      let offerId = '';
      for (let i = 0; i < 25; i += 1) {
        const res = await apiFetch<{ offers: Array<{ offer_id: string; order_id: string }> }>(
          `/api/riders/${rider.id}/offers`,
          { token: rider.token },
        );
        const match = res.offers.find((o) => o.order_id === order.id);
        if (match) {
          offerId = match.offer_id;
          break;
        }
        await new Promise((r) => setTimeout(r, 150));
      }
      if (!offerId) throw new Error('Rider took too long to accept. Please try again.');

      await apiFetch(`/api/riders/${rider.id}/offers/${offerId}/accept`, {
        method: 'POST',
        token: rider.token,
      });
      await apiFetch(`/api/orders/${order.id}/status`, {
        method: 'POST',
        token: rider.token,
        body: JSON.stringify({ status: 'PICKED_UP' }),
      });

      const listing = await apiFetch<NearbyRescueListing>(`/api/orders/${order.id}/rescue`, {
        method: 'POST',
        token: cust.token,
      });

      setLastOriginalDropoff(origDropoff);
      setSelectedListing(listing);
      setBanner({
        type: 'ok',
        text: `Sample meal #${listing.id.slice(0, 8)} is now live nearby at ${listing.discount_percent}% off!`,
      });
      await refreshNearby(claimant);
    } catch (err) {
      if (err instanceof ApiClientError) {
        setBanner({
          type: 'err',
          text:
            err.code === 'ITEM_NOT_RESCUABLE'
              ? `Safety check blocked this item: ${err.message}`
              : err.message,
        });
      } else {
        setBanner({ type: 'err', text: err instanceof Error ? err.message : 'Something went wrong' });
      }
    } finally {
      setDemoBusy(false);
    }
  }

  async function handleClaim(listingId: string) {
    setClaimingId(listingId);
    setBanner(null);
    try {
      const claimant = await ensureClaimant();
      const res = await apiFetch<ClaimRescueResult>(`/api/rescue/${listingId}/claim`, {
        method: 'POST',
        token: claimant.token,
        body: JSON.stringify({ dropoff: claimantPin }),
      });
      saveOrderToken(res.order_id, claimant.token, 'your_order');
      setClaimedOrdersByListing((prev) => ({ ...prev, [listingId]: res.order_id }));
      setBanner({
        type: 'ok',
        text: `Meal claimed for ₹${res.claimed_price}! The rider is now heading straight to your drop-off spot.`,
      });
      await refreshNearby(claimant);
    } catch (err) {
      if (err instanceof ApiClientError) {
        setBanner({ type: 'err', text: err.message });
      } else {
        setBanner({ type: 'err', text: err instanceof Error ? err.message : 'Could not claim meal' });
      }
    } finally {
      setClaimingId(null);
    }
  }

  async function testProximityAntiMisuse() {
    const target = listings[0];
    if (!target || !lastOriginalDropoff) {
      setBanner({
        type: 'err',
        text: 'Create a sample meal first so we can test the safety distance check.',
      });
      return;
    }
    try {
      const claimant = await ensureClaimant();
      await apiFetch(`/api/rescue/${target.id}/claim`, {
        method: 'POST',
        token: claimant.token,
        body: JSON.stringify({
          dropoff: {
            lat: lastOriginalDropoff.lat + 0.0005,
            lng: lastOriginalDropoff.lng + 0.0005,
          },
        }),
      });
    } catch (err) {
      if (err instanceof ApiClientError) {
        setBanner({
          type: 'ok',
          text: `Fair-use distance check worked! Blocked claim too close to the first buyer: ${err.message}`,
        });
      }
    }
  }

  return (
    <div className="space-y-6">
      {/* Hero Banner */}
      <section className="relative overflow-hidden rounded-[12px] border border-black/10 bg-[#E2E2E2]/45 p-6 shadow-[4px_4px_14px_rgba(0,0,0,0.05)] md:p-8">
        <div className="flex flex-col justify-between gap-6 lg:flex-row lg:items-end">
          <div className="space-y-2.5">
            <p className="text-xs font-medium text-neutral-600">
              Hot meals from cancelled nearby deliveries — save up to 70% instead of wasting food!
            </p>
            <h1 className="text-3xl font-extrabold tracking-tight text-[#03081F] sm:text-4xl">
              Food Rescue Deals
            </h1>

            <div className="flex flex-wrap items-center gap-2.5 pt-1">
              <span className="inline-flex items-center gap-1.5 rounded-[120px] bg-[#03081F] px-4 py-2 text-xs font-semibold text-white">
                <MapPin className="h-3.5 w-3.5 text-[#FC8A06]" />
                Within 3 km of You
              </span>
              <span className="inline-flex items-center gap-1.5 rounded-[120px] bg-[#03081F] px-4 py-2 text-xs font-semibold text-white">
                <ShieldAlert className="h-3.5 w-3.5 text-[#FC8A06]" />
                Freshness &amp; Fair-Use Checked
              </span>
              <span className="inline-flex items-center gap-1.5 rounded-[120px] bg-[#FC8A06] px-4 py-2 text-xs font-bold text-white">
                <Radio className="h-3.5 w-3.5" />
                {connectionState === 'open' ? 'Live Updates On' : 'Connecting...'}
              </span>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2.5">
            <button
              type="button"
              disabled={demoBusy}
              onClick={() => void launchRescueDemo({ dietaryType: 'VEG' })}
              className="inline-flex items-center gap-1.5 rounded-[120px] bg-[#FC8A06] px-5 py-2.5 text-xs font-bold text-white shadow-sm transition hover:bg-[#e57c04] disabled:opacity-50"
            >
              <Sparkles className="h-3.5 w-3.5" />
              {demoBusy ? 'Creating Meal...' : 'Create Sample Meal'}
            </button>
            <button
              type="button"
              disabled={demoBusy}
              onClick={() => void launchRescueDemo({ perishable: true })}
              className="inline-flex items-center gap-1.5 rounded-[120px] bg-[#03081F] px-4 py-2.5 text-xs font-semibold text-white transition hover:bg-[#0d1640] disabled:opacity-50"
            >
              <ShieldAlert className="h-3.5 w-3.5 text-[#FC8A06]" />
              Try Blocking Cold Shake
            </button>
            <button
              type="button"
              onClick={() => void testProximityAntiMisuse()}
              className="inline-flex items-center gap-1.5 rounded-[120px] border border-black/15 bg-white px-4 py-2.5 text-xs font-semibold text-[#03081F] transition hover:bg-[#F5F5F5]"
            >
              Test Same-House Block
            </button>
          </div>
        </div>
      </section>

      {/* Dietary Tabs Strip */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-[12px] bg-[#FC8A06] px-4 py-2.5 text-white shadow-sm">
        <div className="flex flex-wrap items-center gap-2">
          <span className="mr-2 text-xs font-bold uppercase tracking-wide text-white/90">
            Food Type:
          </span>
          {(['ALL', 'VEG', 'NON_VEG'] as const).map((d) => (
            <button
              key={d}
              type="button"
              onClick={() => setDietary(d)}
              className={`inline-flex items-center gap-1 rounded-[120px] px-4 py-1.5 text-xs font-bold transition ${
                dietary === d
                  ? 'bg-[#03081F] text-white'
                  : 'bg-white/15 text-white hover:bg-white/25'
              }`}
            >
              {d === 'VEG' && <Leaf className="h-3 w-3" />}
              {d === 'ALL' ? 'All Meals' : d === 'VEG' ? 'Veg Only' : 'Non-Veg'}
            </button>
          ))}
        </div>

        <div className="flex items-center gap-1.5 font-mono text-xs font-semibold">
          <MapPin className="h-3.5 w-3.5" />
          Drop-Off Pin: {claimantPin.lat.toFixed(4)}, {claimantPin.lng.toFixed(4)}
        </div>
      </div>

      {banner && (
        <div
          className={`flex items-center gap-2.5 rounded-[12px] border px-4 py-3 text-xs font-medium ${
            banner.type === 'ok'
              ? 'border-[#028643]/30 bg-[#028643]/10 text-[#028643]'
              : 'border-rose-300 bg-rose-50 text-rose-700'
          }`}
        >
          {banner.type === 'ok' ? (
            <CheckCircle2 className="h-4 w-4 shrink-0" />
          ) : (
            <AlertTriangle className="h-4 w-4 shrink-0" />
          )}
          <span>{banner.text}</span>
        </div>
      )}

      <div className="grid grid-cols-1 gap-5 lg:grid-cols-12">
        <div className="space-y-4 lg:col-span-5">
          <LiveMap
            center={claimantPin}
            zoom={13}
            claimantPin={claimantPin}
            rescueRingCenter={claimantPin}
            rescues={listings.map((l) => ({
              id: l.id,
              order_id: l.order_id,
              lat: l.lat,
              lng: l.lng,
              dietary_type: l.dietary_type,
              current_price: l.current_price,
              status: l.status,
            }))}
            onMapClick={(coords) => setClaimantPin(coords)}
            heightClass="h-[340px]"
          />
          <p className="text-[11px] text-neutral-500">
            Tap anywhere on the map to choose where you want your rescued meal delivered (3 km
            search circle shown in orange).
          </p>

          {/* Dark Navy Live Updates Box */}
          <div className="rounded-[12px] bg-[#03081F] p-4 text-white shadow-[5px_5px_14px_rgba(3,8,31,0.15)]">
            <div className="flex items-center justify-between border-b border-white/15 pb-2.5">
              <div className="flex items-center gap-2 text-xs font-bold">
                <Clock className="h-4 w-4 text-[#FC8A06]" />
                Recent Meal Activity
              </div>
              <span className="text-[10px] font-semibold text-emerald-300">● Live</span>
            </div>

            <div className="mt-2.5 max-h-40 space-y-1.5 overflow-y-auto text-[11px]">
              {sseFeed.length === 0 ? (
                <div className="text-white/55">Waiting for nearby meal updates...</div>
              ) : (
                sseFeed.map((e, idx) => (
                  <div
                    key={`${e.listing_id}-${e.type}-${idx}`}
                    className="flex items-center justify-between rounded-[8px] bg-white/10 px-2.5 py-1.5 text-white"
                  >
                    <span className="font-semibold text-[#FC8A06]">
                      {EVENT_LABELS[e.type] ?? e.type}
                    </span>
                    <span className="font-mono text-white/80">Meal #{e.listing_id.slice(0, 6)}</span>
                  </div>
                ))
              )}
            </div>
          </div>
        </div>

        <div className="lg:col-span-7">
          {listings.length === 0 && Object.keys(claimedOrdersByListing).length === 0 ? (
            <div className="bg-tile-grid flex h-full min-h-[340px] flex-col items-center justify-center rounded-[12px] border border-dashed border-black/20 p-8 text-center">
              <span className="flex h-12 w-12 items-center justify-center rounded-full bg-[#FC8A06]/15 text-[#FC8A06]">
                <Sparkles className="h-6 w-6" />
              </span>
              <h3 className="mt-3 text-base font-bold text-[#03081F]">
                No Discounted Meals Nearby Right Now
              </h3>
              <p className="mt-1 max-w-sm text-xs leading-relaxed text-neutral-600">
                Click &ldquo;Create Sample Meal&rdquo; above to see how a cancelled delivery near you
                appears at a big discount.
              </p>
            </div>
          ) : (
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              {listings.map((listing) => (
                <RescueCard
                  key={listing.id}
                  listing={listing}
                  claiming={claimingId === listing.id}
                  claimedOrderId={claimedOrdersByListing[listing.id]}
                  onClaim={(id) => void handleClaim(id)}
                  onInspect={(l) => setSelectedListing(l)}
                />
              ))}
              {Object.entries(claimedOrdersByListing)
                .filter(([lid]) => !listings.some((l) => l.id === lid))
                .map(([lid, oid]) => (
                  <div
                    key={lid}
                    className="rounded-[12px] border border-[#028643]/30 bg-white p-5 shadow-[5px_5px_14px_rgba(0,0,0,0.08)]"
                  >
                    <span className="rounded-[120px] bg-[#028643] px-2.5 py-0.5 text-[10px] font-bold text-white">
                      MEAL CLAIMED #{lid.slice(0, 8)}
                    </span>
                    <p className="mt-2.5 text-xs leading-relaxed text-neutral-600">
                      The rider has received your address and is heading your way now.
                    </p>
                    <a
                      href={`/track/${oid}`}
                      className="mt-4 inline-flex w-full items-center justify-center rounded-[120px] bg-[#03081F] px-4 py-2.5 text-xs font-bold text-white hover:bg-[#FC8A06]"
                    >
                      Follow Your Rider →
                    </a>
                  </div>
                ))}
            </div>
          )}

          {selectedListing && (
            <div className="mt-3 rounded-[12px] border border-black/10 bg-[#FAFAFA] px-3.5 py-2 text-[11px] font-medium text-[#03081F]">
              Viewing meal #{selectedListing.id.slice(0, 8)} from {selectedListing.restaurant_name}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
