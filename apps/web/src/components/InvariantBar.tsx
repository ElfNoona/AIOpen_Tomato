'use client';

import React from 'react';
import { Activity, AlertTriangle, Bike, CheckCircle2, Clock, Sparkles } from 'lucide-react';
import type { OpsSnapshot } from '@/lib/api';

interface InvariantBarProps {
  snapshot: OpsSnapshot | null;
}

export function InvariantBar({ snapshot }: InvariantBarProps) {
  const doubleAssign = snapshot?.invariants.double_assignments ?? 0;
  const capViolations = snapshot?.invariants.capacity_violations ?? 0;
  const activeOrders = snapshot
    ? snapshot.counts.placed +
      snapshot.counts.accepted +
      snapshot.counts.ready +
      snapshot.counts.picked_up
    : 0;
  const waitingForRider = snapshot?.counts.waiting_for_rider ?? snapshot?.counts.ready ?? 0;
  const pendingOffers = snapshot?.counts.pending_offers ?? 0;
  const onlineRiders = snapshot?.counts.online_riders ?? 0;

  return (
    <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
      <div
        className={`rounded-[12px] border p-3.5 shadow-[4px_4px_12px_rgba(0,0,0,0.05)] ${
          doubleAssign === 0
            ? 'border-[#028643]/25 bg-white'
            : 'animate-pulse border-rose-500 bg-rose-50'
        }`}
      >
        <div className="flex items-center justify-between text-[11px] font-medium text-neutral-500">
          <span>Order Mix-Ups</span>
          {doubleAssign === 0 ? (
            <CheckCircle2 className="h-4 w-4 text-[#028643]" />
          ) : (
            <AlertTriangle className="h-4 w-4 text-rose-600" />
          )}
        </div>
        <div
          className={`mt-1.5 font-mono text-2xl font-extrabold ${
            doubleAssign === 0 ? 'text-[#028643]' : 'text-rose-600'
          }`}
        >
          {doubleAssign}
        </div>
      </div>

      <div
        className={`rounded-[12px] border p-3.5 shadow-[4px_4px_12px_rgba(0,0,0,0.05)] ${
          capViolations === 0
            ? 'border-[#028643]/25 bg-white'
            : 'animate-pulse border-rose-500 bg-rose-50'
        }`}
      >
        <div className="flex items-center justify-between text-[11px] font-medium text-neutral-500">
          <span>Overloaded Riders</span>
          {capViolations === 0 ? (
            <CheckCircle2 className="h-4 w-4 text-[#028643]" />
          ) : (
            <AlertTriangle className="h-4 w-4 text-rose-600" />
          )}
        </div>
        <div
          className={`mt-1.5 font-mono text-2xl font-extrabold ${
            capViolations === 0 ? 'text-[#028643]' : 'text-rose-600'
          }`}
        >
          {capViolations}
        </div>
      </div>

      <div className="rounded-[12px] border border-black/10 bg-white p-3.5 shadow-[4px_4px_12px_rgba(0,0,0,0.05)]">
        <div className="flex items-center justify-between text-[11px] font-medium text-neutral-500">
          <span>Riders Online</span>
          <Bike className="h-4 w-4 text-[#03081F]" />
        </div>
        <div className="mt-1.5 font-mono text-2xl font-extrabold text-[#03081F]">
          {onlineRiders}
        </div>
      </div>

      <div className="rounded-[12px] border border-black/10 bg-white p-3.5 shadow-[4px_4px_12px_rgba(0,0,0,0.05)]">
        <div className="flex items-center justify-between text-[11px] font-medium text-neutral-500">
          <span>Waiting for Rider</span>
          <Clock className="h-4 w-4 text-[#FC8A06]" />
        </div>
        <div className="mt-1.5 flex items-baseline gap-2 font-mono">
          <span className="text-2xl font-extrabold text-[#FC8A06]">{waitingForRider}</span>
          <span className="text-[10px] font-medium text-neutral-500">
            {pendingOffers > 0
              ? `(${pendingOffers} offered)`
              : waitingForRider > 0 && onlineRiders === 0
                ? '(no riders)'
                : waitingForRider > 0
                  ? '(in queue)'
                  : ''}
          </span>
        </div>
      </div>

      <div className="rounded-[12px] border border-black/10 bg-white p-3.5 shadow-[4px_4px_12px_rgba(0,0,0,0.05)]">
        <div className="flex items-center justify-between text-[11px] font-medium text-neutral-500">
          <span>Orders in Progress</span>
          <Activity className="h-4 w-4 text-[#03081F]" />
        </div>
        <div className="mt-1.5 flex items-baseline gap-2 font-mono">
          <span className="text-2xl font-extrabold text-[#03081F]">{activeOrders}</span>
          <span className="text-[11px] font-medium text-neutral-500">
            / {snapshot?.counts.delivered ?? 0} done
          </span>
        </div>
      </div>

      <div className="rounded-[12px] border border-[#FC8A06]/30 bg-[#FC8A06] p-3.5 text-white shadow-[4px_4px_12px_rgba(252,138,6,0.2)]">
        <div className="flex items-center justify-between text-[11px] font-medium text-white/90">
          <span>Meals to Rescue</span>
          <Sparkles className="h-4 w-4 text-white" />
        </div>
        <div className="mt-1.5 font-mono text-2xl font-extrabold">
          {snapshot?.counts.active_rescues ?? 0}
        </div>
      </div>
    </div>
  );
}
