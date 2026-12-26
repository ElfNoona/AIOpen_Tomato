import {
  AppError,
  DEFAULT_RIDER_CAPACITY,
  ERROR_CODES,
  type LoginInput,
  type RegisterInput,
  type UserRole,
} from '@tomato/shared';
import { query, withTransaction } from '../../config/db';
import { hashPassword, signJwt, verifyPassword } from '../../utils/crypto';

export interface AuthUserResult {
  id: string;
  email: string;
  name: string;
  role: UserRole;
  restaurant_id?: string;
  capacity?: number;
}

export interface AuthResponse {
  user: AuthUserResult;
  token: string;
}

interface UserRow {
  id: string;
  email: string;
  password_hash: string;
  name: string;
  role: UserRole;
  default_lat: number | null;
  default_lng: number | null;
}

const DEFAULT_CITY_CENTER = { lat: 12.9716, lng: 77.5946 };

export async function registerUser(input: RegisterInput): Promise<AuthResponse> {
  const email = input.email.toLowerCase().trim();
  const existing = await query<{ id: string }>(
    'SELECT id FROM users WHERE email = $1',
    [email],
  );
  if (existing.rowCount && existing.rowCount > 0) {
    throw new AppError(409, ERROR_CODES.CONFLICT, 'An account with this email already exists');
  }

  const passwordHash = await hashPassword(input.password);

  return withTransaction(async (client) => {
    const userRes = await client.query<UserRow>(
      `INSERT INTO users (email, password_hash, name, role, default_lat, default_lng)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING id, email, password_hash, name, role, default_lat, default_lng`,
      [
        email,
        passwordHash,
        input.name.trim(),
        input.role,
        input.lat ?? null,
        input.lng ?? null,
      ],
    );

    const user = userRes.rows[0]!;
    let restaurantId: string | undefined;
    let capacity: number | undefined;

    if (user.role === 'restaurant') {
      const restRes = await client.query<{ id: string }>(
        `INSERT INTO restaurants (id, owner_user_id, name, lat, lng)
         VALUES ($1, $1, $2, $3, $4)
         RETURNING id`,
        [
          user.id,
          user.name,
          input.lat ?? DEFAULT_CITY_CENTER.lat,
          input.lng ?? DEFAULT_CITY_CENTER.lng,
        ],
      );
      restaurantId = restRes.rows[0]!.id;
    } else if (user.role === 'rider') {
      const riderCapacity = input.capacity ?? DEFAULT_RIDER_CAPACITY;
      await client.query(
        `INSERT INTO riders (id, capacity, active_orders, last_lat, last_lng)
         VALUES ($1, $2, 0, $3, $4)`,
        [user.id, riderCapacity, input.lat ?? null, input.lng ?? null],
      );
      capacity = riderCapacity;
    }

    const token = signJwt({
      sub: user.id,
      role: user.role,
      email: user.email,
      name: user.name,
      ...(restaurantId ? { restaurantId } : {}),
    });

    return {
      user: {
        id: user.id,
        email: user.email,
        name: user.name,
        role: user.role,
        ...(restaurantId ? { restaurant_id: restaurantId } : {}),
        ...(capacity !== undefined ? { capacity } : {}),
      },
      token,
    };
  });
}

export async function loginUser(input: LoginInput): Promise<AuthResponse> {
  const email = input.email.toLowerCase().trim();
  const res = await query<UserRow>(
    `SELECT id, email, password_hash, name, role, default_lat, default_lng
     FROM users WHERE email = $1`,
    [email],
  );

  const user = res.rows[0];
  if (!user) {
    throw new AppError(401, ERROR_CODES.UNAUTHORIZED, 'Invalid email or password');
  }

  const valid = await verifyPassword(input.password, user.password_hash);
  if (!valid) {
    throw new AppError(401, ERROR_CODES.UNAUTHORIZED, 'Invalid email or password');
  }

  let restaurantId: string | undefined;
  let capacity: number | undefined;

  if (user.role === 'restaurant') {
    const restRes = await query<{ id: string }>(
      'SELECT id FROM restaurants WHERE owner_user_id = $1',
      [user.id],
    );
    restaurantId = restRes.rows[0]?.id;
  } else if (user.role === 'rider') {
    const riderRes = await query<{ capacity: number }>(
      'SELECT capacity FROM riders WHERE id = $1',
      [user.id],
    );
    capacity = riderRes.rows[0]?.capacity;
  }

  const token = signJwt({
    sub: user.id,
    role: user.role,
    email: user.email,
    name: user.name,
    ...(restaurantId ? { restaurantId } : {}),
  });

  return {
    user: {
      id: user.id,
      email: user.email,
      name: user.name,
      role: user.role,
      ...(restaurantId ? { restaurant_id: restaurantId } : {}),
      ...(capacity !== undefined ? { capacity } : {}),
    },
    token,
  };
}

export async function getUserProfile(userId: string) {
  const res = await query<{
    id: string;
    email: string;
    name: string;
    role: UserRole;
    default_lat: number | null;
    default_lng: number | null;
    created_at: string;
  }>(
    `SELECT id, email, name, role, default_lat, default_lng, created_at
     FROM users WHERE id = $1`,
    [userId],
  );
  const user = res.rows[0];
  if (!user) {
    throw new AppError(404, ERROR_CODES.NOT_FOUND, 'User not found');
  }

  if (user.role === 'restaurant') {
    const rest = await query<{
      id: string;
      name: string;
      lat: number;
      lng: number;
      food_rescue_enabled: boolean;
    }>(
      'SELECT id, name, lat, lng, food_rescue_enabled FROM restaurants WHERE owner_user_id = $1',
      [user.id],
    );
    return { ...user, restaurant: rest.rows[0] ?? null };
  }

  if (user.role === 'rider') {
    const rider = await query<{
      capacity: number;
      active_orders: number;
      last_lat: number | null;
      last_lng: number | null;
      last_seen_at: string | null;
    }>(
      'SELECT capacity, active_orders, last_lat, last_lng, last_seen_at FROM riders WHERE id = $1',
      [user.id],
    );
    return { ...user, rider: rider.rows[0] ?? null };
  }

  return user;
}

export async function ensureDemoAdmin(): Promise<void> {
  const email = 'admin@tomato.live';
  const existing = await query<{ id: string }>('SELECT id FROM users WHERE email = $1', [email]);
  if (existing.rowCount && existing.rowCount > 0) {
    return;
  }

  const passwordHash = await hashPassword('admin123456', 8);
  await query(
    `INSERT INTO users (email, password_hash, name, role)
     VALUES ($1, $2, $3, 'admin')
     ON CONFLICT (email) DO NOTHING`,
    [email, passwordHash, 'Tomato Ops Admin'],
  );
}

