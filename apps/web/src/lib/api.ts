import type {
  DelayClassification,
  DietaryType,
  OrderStatus,
  OrderTrackEvent,
  PaymentStatus,
  RescueOutcome,
  RescueStatus,
  UserRole,
} from '@tomato/shared';

export const API_BASE_URL = (
  process.env.NEXT_PUBLIC_API_URL || 'http://localhost:3001'
).replace(/\/+$/, '');

export const DEMO_ADMIN_EMAIL_HINT =
  process.env.NEXT_PUBLIC_DEMO_ADMIN_EMAIL || '';

const ADMIN_SESSION_KEY = 'tomato_admin_session_v1';
const ORDER_TOKENS_KEY = 'tomato_order_tokens_v1';

export interface SessionUser {
  id: string;
  email: string;
  name: string;
  role: UserRole;
  restaurant_id?: string;
}

export interface AdminSession {
  token: string;
  user: SessionUser;
}

export interface StoredOrderToken {
  token: string;
  roleLabel: string;
}

export class ApiClientError extends Error {
  public readonly status: number;
  public readonly code: string;
  public readonly details?: unknown;

  constructor(status: number, code: string, message: string, details?: unknown) {
    super(message);
    this.name = 'ApiClientError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export async function apiFetch<T>(
  path: string,
  options: RequestInit & { token?: string; idempotencyKey?: string } = {},
): Promise<T> {
  const { token, idempotencyKey, headers, ...rest } = options;
  const mergedHeaders = new Headers(headers);
  if (!mergedHeaders.has('Content-Type') && rest.body !== undefined) {
    mergedHeaders.set('Content-Type', 'application/json');
  }
  if (token) {
    mergedHeaders.set('Authorization', `Bearer ${token}`);
  }
  if (idempotencyKey) {
    mergedHeaders.set('Idempotency-Key', idempotencyKey);
  }

  const res = await fetch(`${API_BASE_URL}${path}`, {
    ...rest,
    headers: mergedHeaders,
  });

  const text = await res.text();
  let json: unknown = null;
  if (text) {
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
  }

  if (!res.ok) {
    const errObj = (json as { error?: { code?: string; message?: string; details?: unknown } })
      ?.error;
    throw new ApiClientError(
      res.status,
      errObj?.code ?? `HTTP_${res.status}`,
      errObj?.message ?? `Request failed with status ${res.status}`,
      errObj?.details,
    );
  }

  return json as T;
}

let inMemoryAdminSession: AdminSession | null = null;

export function getAdminSession(): AdminSession | null {
  if (typeof window === 'undefined') return null;
  if (inMemoryAdminSession) return inMemoryAdminSession;
  try {
    const raw = window.sessionStorage.getItem(ADMIN_SESSION_KEY);
    if (!raw) return null;
    inMemoryAdminSession = JSON.parse(raw) as AdminSession;
    return inMemoryAdminSession;
  } catch {
    return null;
  }
}

export function setAdminSession(session: AdminSession): void {
  inMemoryAdminSession = session;
  if (typeof window !== 'undefined') {
    window.sessionStorage.setItem(ADMIN_SESSION_KEY, JSON.stringify(session));
    window.dispatchEvent(new Event('tomato-auth-changed'));
  }
}

export function clearAdminSession(): void {
  inMemoryAdminSession = null;
  if (typeof window !== 'undefined') {
    window.sessionStorage.removeItem(ADMIN_SESSION_KEY);
    window.dispatchEvent(new Event('tomato-auth-changed'));
  }
}

export function saveOrderToken(orderId: string, token: string, roleLabel = 'customer'): void {
  if (typeof window === 'undefined') return;
  try {
    const raw = window.sessionStorage.getItem(ORDER_TOKENS_KEY);
    const map = raw ? (JSON.parse(raw) as Record<string, StoredOrderToken>) : {};
    map[orderId] = { token, roleLabel };
    window.sessionStorage.setItem(ORDER_TOKENS_KEY, JSON.stringify(map));
    window.dispatchEvent(new Event('tomato-order-tokens-changed'));
  } catch {
    // ignore storage quota errors
  }
}

export function getSavedOrders(): Array<{ orderId: string; token: string; roleLabel: string }> {
  if (typeof window === 'undefined') return [];
  try {
    const raw = window.sessionStorage.getItem(ORDER_TOKENS_KEY);
    if (!raw) return [];
    const map = JSON.parse(raw) as Record<string, StoredOrderToken>;
    return Object.entries(map)
      .map(([orderId, v]) => ({ orderId, token: v.token, roleLabel: v.roleLabel }))
      .reverse();
  } catch {
    return [];
  }
}

export function openSupportWidget(detail?: { orderId?: string; question?: string }): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(new CustomEvent('tomato-open-support', { detail }));
}

export function getOrderToken(orderId: string): StoredOrderToken | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.sessionStorage.getItem(ORDER_TOKENS_KEY);
    if (raw) {
      const map = JSON.parse(raw) as Record<string, StoredOrderToken>;
      if (map[orderId]) return map[orderId]!;
    }
  } catch {
    // ignore
  }
  const admin = getAdminSession();
  if (admin) {
    return { token: admin.token, roleLabel: admin.user.role };
  }
  return null;
}

export async function loginWithPassword(
  email: string,
  password: string,
): Promise<AdminSession> {
  const res = await apiFetch<{ user: SessionUser; token: string }>('/api/auth/login', {
    method: 'POST',
    body: JSON.stringify({ email, password }),
  });
  return { user: res.user, token: res.token };
}

export interface HealthResponse {
  status: 'ok' | 'degraded';
  db: 'up' | 'down';
  redis: 'up' | 'down';
  worker: boolean;
  eval_hooks: boolean;
  timestamp: string;
}

export interface OpsRider {
  id: string;
  capacity: number;
  active_orders: number;
  online: boolean;
  carrying_rescue: boolean;
  lat: number | null;
  lng: number | null;
}

export interface OpsOrder {
  id: string;
  status: OrderStatus;
  payment_status: PaymentStatus;
  total: number;
  restaurant_id: string;
  restaurant_name: string;
  assigned_rider_id: string | null;
  pickup: { lat: number; lng: number };
  effective_dropoff: { lat: number; lng: number };
  rescue_outcome: RescueOutcome | null;
  created_at: string;
  updated_at: string;
}

export interface OpsPendingOffer {
  id: string;
  order_id: string;
  rider_id: string;
  attempt: number;
  expires_at: string;
}

export interface OpsRescue {
  id: string;
  order_id: string;
  status: RescueStatus;
  original_price: number;
  current_price: number;
  claimed_price: number | null;
  dietary_type: DietaryType;
  expires_at: string;
  lat: number;
  lng: number;
}

export interface OpsSnapshot {
  invariants: {
    double_assignments: number;
    multi_pending_orders: number;
    capacity_violations: number;
  };
  counts: {
    online_riders: number;
    total_orders: number;
    placed: number;
    accepted: number;
    ready: number;
    waiting_for_rider?: number;
    picked_up: number;
    delivered: number;
    cancelled: number;
    pending_offers: number;
    active_rescues: number;
  };
  riders: OpsRider[];
  orders: OpsOrder[];
  pending_offers: OpsPendingOffer[];
  rescues: OpsRescue[];
  timestamp: string;
}

export interface OrderDetailResponse {
  id: string;
  customer_id: string;
  restaurant_id: string;
  assigned_rider_id: string | null;
  status: OrderStatus;
  items?: Array<{ name?: string; title?: string; quantity?: number; qty?: number; price?: number }>;
  total: number;
  dietary_type?: DietaryType;
  dropoff?: { lat: number; lng: number };
  payment_status: PaymentStatus;
  rescue_outcome?: RescueOutcome | null;
  estimated_refund?: number;
  redacted?: boolean;
  message?: string;
  created_at: string;
  updated_at: string;
  history?: Array<{
    id: string;
    from_status: string | null;
    to_status: OrderStatus;
    actor_role: string | null;
    reason: string | null;
    created_at: string;
  }>;
}

export interface NearbyRescueListing {
  id: string;
  order_id: string;
  restaurant_id: string;
  restaurant_name: string;
  status: RescueStatus;
  dietary_type: DietaryType;
  items: Array<{ name?: string; title?: string; quantity?: number; qty?: number; price?: number }>;
  original_price: number;
  current_price: number;
  discount_percent: number;
  distance_meters?: number;
  lat: number;
  lng: number;
  remaining_ttl_seconds: number;
  expires_at: string;
  created_at: string;
}

export interface ClaimRescueResult {
  listing_id: string;
  order_id: string;
  status: 'CLAIMED';
  order_status: OrderStatus;
  claimed_price: number;
  dropoff: { lat: number; lng: number };
  original_customer_refund: number;
  restaurant_bonus: number;
  rider_full_trip_payout: number;
  claimed_at: string;
}

export interface SupportAskResult {
  answer: string;
  order_id: string | null;
  order_status: OrderStatus | null;
  delay_reason: DelayClassification;
  tool_calls_made: string[];
  mode: 'gemini' | 'deterministic_fallback';
}

export type { OrderTrackEvent };

