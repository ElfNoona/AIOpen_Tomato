import fs from 'node:fs';
import path from 'node:path';
import type { NextConfig } from 'next';

function readPublicEnvFromRoot(): Record<string, string> {
  const out: Record<string, string> = {};
  const rootEnv = path.resolve(__dirname, '../../.env');
  if (!fs.existsSync(rootEnv)) return out;

  for (const line of fs.readFileSync(rootEnv, 'utf8').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    const val = trimmed.slice(eq + 1).trim();
    // Strictly allowlist NEXT_PUBLIC_* keys only — never expose server secrets
    if (key.startsWith('NEXT_PUBLIC_') && val) {
      out[key] = val;
    }
  }
  return out;
}

const publicRootEnv = readPublicEnvFromRoot();

const nextConfig: NextConfig = {
  transpilePackages: ['@tomato/shared'],
  env: {
    NEXT_PUBLIC_API_URL:
      process.env.NEXT_PUBLIC_API_URL ??
      publicRootEnv.NEXT_PUBLIC_API_URL ??
      'http://localhost:3001',
    ...(process.env.NEXT_PUBLIC_DEMO_ADMIN_EMAIL || publicRootEnv.NEXT_PUBLIC_DEMO_ADMIN_EMAIL
      ? {
          NEXT_PUBLIC_DEMO_ADMIN_EMAIL:
            process.env.NEXT_PUBLIC_DEMO_ADMIN_EMAIL ?? publicRootEnv.NEXT_PUBLIC_DEMO_ADMIN_EMAIL,
        }
      : {}),
  },
};

export default nextConfig;

