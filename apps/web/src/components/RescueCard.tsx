'use client';

import React, { useEffect, useState } from 'react';
import Link from 'next/link';
import { ArrowUpRight, Clock, Leaf, MapPin, Sparkles } from 'lucide-react';
import type { NearbyRescueListing } from '@/lib/api';

interface RescueCardProps {
  listing: NearbyRescueListing;
  claiming: boolean;
  claimedOrderId?: string;
  onClaim: (listingId: string) => void;
  onInspect: (listing: NearbyRescueListing) => void;
}

export function RescueCard({
  listing,
  claiming,
  claimedOrderId,
  onClaim,
  onInspect,
}: RescueCardProps) {
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    const id = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);

  const createdMs = new Date(listing.created_at).getTime();
  const expiresMs = new Date(listing.expires_at).getTime();
  const remainingSec = Math.max(0, Math.ceil((expiresMs - nowMs) / 1000));
  const totalSec = Math.max(1, Math.round((expiresMs - createdMs) / 1000));
  const progress = Math.max(0, Math.min(1, (nowMs - createdMs) / Math.max(1, expiresMs - createdMs)));

  const basePrice = listing.original_price * 0.55;
  const minPrice = listing.original_price * 0.3;
  const livePrice = Math.max(
    minPrice,
    Math.round((basePrice - (basePrice - minPrice) * progress) * 100) / 100,
  );
  const displayPrice = listing.status === 'RESCUABLE' ? livePrice : listing.current_price;
  const discountPct =
    listing.original_price > 0
      ? Math.round(((listing.original_price - displayPrice) / listing.original_price) * 100)
      : listing.discount_percent;

  const isVeg = listing.dietary_type === 'VEG';

  return (
    <div
      onClick={() => onInspect(listing)}
      className="relative cursor-pointer overflow-hidden rounded-[12px] border border-black/10 bg-white p-5 shadow-[5px_5px_14px_0px_rgba(0,0,0,0.08)] transition hover:-translate-y-0.5 hover:border-[#FC8A06]"
    >
      {/* Hanging Discount Tab */}
      <div className="absolute right-4 top-0 rounded-b-[12px] bg-[#03081F] px-3 py-1.5 font-mono text-xs font-bold text-white shadow-sm">
        -{discountPct}%
      </div>

      <div className="pr-14">
        <span
          className={`inline-flex items-center gap-1 rounded-[120px] px-2.5 py-0.5 text-[10px] font-bold text-white ${
            isVeg ? 'bg-[#028643]' : 'bg-rose-600'
          }`}
        >
          <Leaf className="h-2.5 w-2.5" />
          {isVeg ? 'VEG' : 'NON-VEG'}
        </span>

        <h3 className="mt-2 text-base font-bold text-[#03081F]">{listing.restaurant_name}</h3>
      </div>

      <div className="mt-2 text-xs font-medium text-neutral-600">
        {listing.items
          .map((i) => `${i.quantity ?? i.qty ?? 1}x ${i.name ?? i.title ?? 'Meal'}`)
          .join(', ')}
      </div>

      <div className="mt-3 flex items-baseline justify-between">
        <div className="flex items-baseline gap-2 font-mono">
          <span className="text-2xl font-extrabold text-[#FC8A06]">₹{displayPrice.toFixed(0)}</span>
          <span className="text-xs text-neutral-400 line-through">
            ₹{listing.original_price.toFixed(0)}
          </span>
        </div>

        <div className="flex items-center gap-3 text-[11px] font-medium text-neutral-600">
          <span className="inline-flex items-center gap-1">
            <Clock className="h-3.5 w-3.5 text-[#FC8A06]" />
            {Math.floor(remainingSec / 60)}m {String(remainingSec % 60).padStart(2, '0')}s left
          </span>
          {listing.distance_meters !== undefined && (
            <span className="inline-flex items-center gap-1">
              <MapPin className="h-3.5 w-3.5 text-[#03081F]" />
              {(listing.distance_meters / 1000).toFixed(2)} km
            </span>
          )}
        </div>
      </div>

      <div className="mt-2.5 h-2 w-full overflow-hidden rounded-full bg-neutral-100">
        <div
          className="h-full bg-[#FC8A06] transition-all duration-1000"
          style={{ width: `${Math.min(100, (remainingSec / totalSec) * 100)}%` }}
        />
      </div>

      <div className="mt-3 rounded-[8px] border border-black/10 bg-[#F8F8F8] px-3 py-2 text-[10px] font-medium text-neutral-600">
        Includes: ₹{(listing.original_price * 0.5).toFixed(0)} first-buyer refund · +₹
        {(displayPrice * 0.2).toFixed(0)} kitchen bonus · ₹
        {Math.max(40, displayPrice * 0.45).toFixed(0)} rider pay
      </div>

      <div className="mt-4">
        {claimedOrderId ? (
          <Link
            href={`/track/${claimedOrderId}`}
            onClick={(e) => e.stopPropagation()}
            className="inline-flex w-full items-center justify-center gap-1.5 rounded-[120px] bg-[#03081F] px-4 py-2.5 text-xs font-bold text-white transition hover:bg-[#0d1640]"
          >
            Claimed! Follow Your Rider
            <ArrowUpRight className="h-3.5 w-3.5 text-[#FC8A06]" />
          </Link>
        ) : (
          <button
            type="button"
            disabled={claiming || listing.status !== 'RESCUABLE' || remainingSec === 0}
            onClick={(e) => {
              e.stopPropagation();
              onClaim(listing.id);
            }}
            className="inline-flex w-full items-center justify-center gap-1.5 rounded-[120px] bg-[#028643] px-4 py-2.5 text-xs font-bold text-white shadow-sm transition hover:bg-[#026f37] disabled:cursor-not-allowed disabled:opacity-50"
          >
            <Sparkles className="h-3.5 w-3.5" />
            {claiming ? 'Claiming Meal...' : 'Claim This Meal Now'}
          </button>
        )}
      </div>
    </div>
  );
}
