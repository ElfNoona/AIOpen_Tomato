'use client';

import React, { useEffect, useRef } from 'react';
import L from 'leaflet';
import 'leaflet/dist/leaflet.css';

export interface MapRiderPin {
  id: string;
  lat: number;
  lng: number;
  state: 'idle' | 'assigned' | 'rescue' | 'offline';
  active_orders?: number;
  capacity?: number;
}

export interface MapPointPin {
  id: string;
  lat: number;
  lng: number;
  label?: string;
  isRescueOverride?: boolean;
}

export interface MapRouteLine {
  id: string;
  from: { lat: number; lng: number };
  to: { lat: number; lng: number };
  color?: string;
  dashed?: boolean;
}

export interface MapRescuePin {
  id: string;
  order_id: string;
  lat: number;
  lng: number;
  dietary_type?: string;
  current_price?: number;
  status?: string;
}

export interface LiveMapProps {
  center?: { lat: number; lng: number };
  zoom?: number;
  riders?: MapRiderPin[];
  restaurants?: MapPointPin[];
  dropoffs?: MapPointPin[];
  routes?: MapRouteLine[];
  rescues?: MapRescuePin[];
  rescueRingCenter?: { lat: number; lng: number } | null;
  claimantPin?: { lat: number; lng: number } | null;
  onMapClick?: (coords: { lat: number; lng: number }) => void;
  onOrderSelect?: (orderId: string) => void;
  heightClass?: string;
}

const RIDER_COLORS: Record<MapRiderPin['state'], string> = {
  idle: '#03081f',
  assigned: '#028643',
  rescue: '#fc8a06',
  offline: '#9ca3af',
};

export default function LiveMap({
  center = { lat: 12.9716, lng: 77.5946 },
  zoom = 13,
  riders = [],
  restaurants = [],
  dropoffs = [],
  routes = [],
  rescues = [],
  rescueRingCenter = null,
  claimantPin = null,
  onMapClick,
  onOrderSelect,
  heightClass = 'h-[420px]',
}: LiveMapProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<L.Map | null>(null);
  const layerGroupRef = useRef<L.LayerGroup | null>(null);
  const onMapClickRef = useRef(onMapClick);
  const onOrderSelectRef = useRef(onOrderSelect);
  onMapClickRef.current = onMapClick;
  onOrderSelectRef.current = onOrderSelect;

  useEffect(() => {
    if (!containerRef.current || mapRef.current) return;

    const map = L.map(containerRef.current, {
      center: [center.lat, center.lng],
      zoom,
      zoomControl: true,
    });

    L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
      attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
      maxZoom: 19,
      referrerPolicy: 'strict-origin-when-cross-origin',
    }).addTo(map);

    const group = L.layerGroup().addTo(map);

    map.on('click', (e: L.LeafletMouseEvent) => {
      onMapClickRef.current?.({
        lat: Number(e.latlng.lat.toFixed(6)),
        lng: Number(e.latlng.lng.toFixed(6)),
      });
    });

    mapRef.current = map;
    layerGroupRef.current = group;

    return () => {
      map.remove();
      mapRef.current = null;
      layerGroupRef.current = null;
    };
  }, []);

  useEffect(() => {
    const map = mapRef.current;
    const group = layerGroupRef.current;
    if (!map || !group) return;

    group.clearLayers();

    // 3 km Food Rescue search radius ring
    if (rescueRingCenter) {
      L.circle([rescueRingCenter.lat, rescueRingCenter.lng], {
        radius: 3000,
        color: '#fc8a06',
        weight: 2,
        dashArray: '6 6',
        fillColor: '#fc8a06',
        fillOpacity: 0.1,
      }).addTo(group);
    }

    // Active route polylines
    for (const r of routes) {
      L.polyline(
        [
          [r.from.lat, r.from.lng],
          [r.to.lat, r.to.lng],
        ],
        {
          color: r.color ?? '#03081f',
          weight: 3,
          opacity: 0.9,
          dashArray: r.dashed ? '6 6' : undefined,
        },
      ).addTo(group);
    }

    // Restaurant pickup pins
    for (const rest of restaurants) {
      L.circleMarker([rest.lat, rest.lng], {
        radius: 7,
        color: '#ffffff',
        weight: 2,
        fillColor: '#e11d48',
        fillOpacity: 0.95,
      })
        .bindTooltip(rest.label ?? `Kitchen ${rest.id.slice(0, 6)}`, { direction: 'top' })
        .addTo(group);
    }

    // Dropoff pins
    for (const d of dropoffs) {
      const marker = L.circleMarker([d.lat, d.lng], {
        radius: 7,
        color: '#ffffff',
        weight: 2,
        fillColor: d.isRescueOverride ? '#fc8a06' : '#2563eb',
        fillOpacity: 0.95,
      }).bindTooltip(d.label ?? `Dropoff ${d.id.slice(0, 6)}`, { direction: 'top' });

      marker.on('click', () => onOrderSelectRef.current?.(d.id));
      marker.addTo(group);
    }

    // Food Rescue markers
    for (const rescue of rescues) {
      L.circleMarker([rescue.lat, rescue.lng], {
        radius: 10,
        color: '#03081f',
        weight: 2,
        fillColor: '#fc8a06',
        fillOpacity: 0.85,
      })
        .bindTooltip(
          `Rescue ${rescue.dietary_type ?? ''} ₹${rescue.current_price ?? ''}`,
          { direction: 'top' },
        )
        .addTo(group);
    }

    // Claimant selected dropoff pin
    if (claimantPin) {
      L.circleMarker([claimantPin.lat, claimantPin.lng], {
        radius: 8,
        color: '#ffffff',
        weight: 2.5,
        fillColor: '#028643',
        fillOpacity: 0.95,
      })
        .bindTooltip('Your Rescue Dropoff', { permanent: false, direction: 'top' })
        .addTo(group);
    }

    // Rider markers
    for (const rider of riders) {
      const color = RIDER_COLORS[rider.state];
      const stateLabel =
        rider.state === 'assigned'
          ? 'Delivering'
          : rider.state === 'rescue'
            ? 'Carrying Rescue Meal'
            : rider.state === 'offline'
              ? 'Offline'
              : 'Available';
      L.circleMarker([rider.lat, rider.lng], {
        radius: rider.state === 'assigned' || rider.state === 'rescue' ? 7 : 5.5,
        color: '#ffffff',
        weight: 2,
        fillColor: color,
        fillOpacity: rider.state === 'offline' ? 0.45 : 0.95,
      })
        .bindTooltip(
          `Rider ${rider.id.slice(0, 6)} · ${stateLabel} (${rider.active_orders ?? 0}/${rider.capacity ?? 2} bags)`,
          { direction: 'top' },
        )
        .addTo(group);
    }
  }, [riders, restaurants, dropoffs, routes, rescues, rescueRingCenter, claimantPin]);

  return (
    <div
      className={`relative w-full overflow-hidden rounded-[12px] border border-black/10 bg-[#F5F5F5] shadow-[5px_5px_14px_0px_rgba(0,0,0,0.06)] ${heightClass}`}
    >
      <div ref={containerRef} className="h-full w-full" />
    </div>
  );
}
