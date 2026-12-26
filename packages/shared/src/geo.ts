import { DEFAULT_RIDER_SPEED_KMH } from './enums';

export interface Coordinates {
  lat: number;
  lng: number;
}

export const EARTH_RADIUS_METERS = 6_371_000;

function toRadians(degrees: number): number {
  return (degrees * Math.PI) / 180;
}

function toDegrees(radians: number): number {
  return (radians * 180) / Math.PI;
}

/**
 * Computes great-circle distance in meters between two WGS84 coordinates.
 */
export function haversineDistanceMeters(a: Coordinates, b: Coordinates): number {
  const dLat = toRadians(b.lat - a.lat);
  const dLng = toRadians(b.lng - a.lng);
  const lat1 = toRadians(a.lat);
  const lat2 = toRadians(b.lat);

  const sinDLat = Math.sin(dLat / 2);
  const sinDLng = Math.sin(dLng / 2);

  const h =
    sinDLat * sinDLat +
    Math.cos(lat1) * Math.cos(lat2) * sinDLng * sinDLng;

  const c = 2 * Math.atan2(Math.sqrt(h), Math.sqrt(Math.max(0, 1 - h)));
  return EARTH_RADIUS_METERS * c;
}

/**
 * Computes great-circle distance in kilometers between two WGS84 coordinates.
 */
export function haversineDistanceKm(a: Coordinates, b: Coordinates): number {
  return haversineDistanceMeters(a, b) / 1000;
}

/**
 * Estimates travel duration in seconds based on Haversine distance and average city speed.
 */
export function estimateEtaSeconds(
  from: Coordinates,
  to: Coordinates,
  speedKmh: number = DEFAULT_RIDER_SPEED_KMH,
): number {
  const effectiveSpeedKmh = speedKmh > 0 ? speedKmh : DEFAULT_RIDER_SPEED_KMH;
  const distanceKm = haversineDistanceKm(from, to);
  const hours = distanceKm / effectiveSpeedKmh;
  return Math.max(0, Math.round(hours * 3600));
}

/**
 * Estimates travel duration in rounded-up minutes (0 when distance is effectively zero).
 */
export function estimateEtaMinutes(
  from: Coordinates,
  to: Coordinates,
  speedKmh: number = DEFAULT_RIDER_SPEED_KMH,
): number {
  const seconds = estimateEtaSeconds(from, to, speedKmh);
  if (seconds === 0) return 0;
  return Math.max(1, Math.ceil(seconds / 60));
}

/**
 * Projects a new coordinate from `origin` given distance in meters and bearing in degrees (0 = North).
 */
export function offsetCoordinates(
  origin: Coordinates,
  distanceMeters: number,
  bearingDeg: number,
): Coordinates {
  const angularDistance = distanceMeters / EARTH_RADIUS_METERS;
  const bearing = toRadians(bearingDeg);
  const lat1 = toRadians(origin.lat);
  const lng1 = toRadians(origin.lng);

  const sinLat1 = Math.sin(lat1);
  const cosLat1 = Math.cos(lat1);
  const sinAd = Math.sin(angularDistance);
  const cosAd = Math.cos(angularDistance);

  const lat2 = Math.asin(sinLat1 * cosAd + cosLat1 * sinAd * Math.cos(bearing));
  const lng2 =
    lng1 +
    Math.atan2(
      Math.sin(bearing) * sinAd * cosLat1,
      cosAd - sinLat1 * Math.sin(lat2),
    );

  const normalizedLng = ((toDegrees(lng2) + 540) % 360) - 180;
  return {
    lat: Number(toDegrees(lat2).toFixed(6)),
    lng: Number(normalizedLng.toFixed(6)),
  };
}

