import { createHash } from 'node:crypto';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type VaultEnv = Record<string, string>;
type GatewayResult =
  | { status: 200; env: VaultEnv }
  | { status: 401 | 403 | 404 | 502; error: string };

interface CacheEntry {
  env: VaultEnv;
  expiresAt: number;
}

const responseCache = new Map<string, CacheEntry>();
const inFlightRequests = new Map<string, Promise<GatewayResult>>();
const MAX_CACHE_ENTRIES = 500;

const noStore = { 'Cache-Control': 'no-store' };

function json(body: Record<string, unknown>, status = 200) {
  return Response.json(body, { status, headers: noStore });
}

function isVaultEnv(value: unknown): value is VaultEnv {
  return Boolean(
    value
    && typeof value === 'object'
    && !Array.isArray(value)
    && Object.values(value).every(entry => typeof entry === 'string'),
  );
}

async function digest(value: string) {
  const bytes = await globalThis.crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(value),
  );
  return Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, '0')).join('');
}

function getCacheTtl() {
  const configuredTtl = process.env.VAULT_CACHE_TTL_MS;
  if (configuredTtl === undefined) return 20_000;

  const ttl = Number(configuredTtl);
  if (!Number.isInteger(ttl) || ttl < 15_000 || ttl > 30_000) {
    throw new Error('VAULT_CACHE_TTL_MS must be an integer from 15000 to 30000.');
  }
  return ttl;
}

async function fetchVaultEnv(
  idSlug: string,
  vaultKey: string,
  apiUrl: string,
  gatewaySecret: string,
): Promise<GatewayResult> {
  let upstream: Response;
  try {
    upstream = await fetch(`${apiUrl.replace(/\/+$/, '')}/${encodeURIComponent(idSlug)}`, {
      headers: {
        Authorization: `Bearer ${gatewaySecret}`,
        'x-env-vault-key': vaultKey,
      },
      cache: 'no-store',
    });
  } catch {
    return { status: 502, error: 'Master vault is unavailable.' };
  }

  if (upstream.status === 401 || upstream.status === 403 || upstream.status === 404) {
    return {
      status: upstream.status,
      error: upstream.status === 404 ? 'Project not found.' : 'Vault access denied.',
    };
  }
  if (!upstream.ok) {
    return { status: 502, error: 'Master vault returned an unexpected response.' };
  }

  let body: unknown;
  try {
    body = await upstream.json();
  } catch {
    return { status: 502, error: 'Master vault returned an invalid response.' };
  }

  const env = body && typeof body === 'object' && 'env' in body
    ? body.env
    : null;
  if (!isVaultEnv(env)) {
    return { status: 502, error: 'Master vault returned an invalid environment object.' };
  }
  return { status: 200, env };
}

export async function GET(
  request: Request,
  context: { params: Promise<{ idSlug: string }> },
) {
  const { idSlug } = await context.params;
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)+$/.test(idSlug)) {
    return json({ error: 'Invalid project identifier.' }, 400);
  }

  const vaultKey = request.headers.get('x-env-vault-key') ?? '';
  if (vaultKey.length < 32 || vaultKey.length > 512) {
    return json({ error: 'Unauthorized.' }, 401);
  }

  const apiUrl = process.env.MASTER_VAULT_API_URL;
  const gatewaySecret = process.env.GATEWAY_INTERNAL_SECRET;
  if (!apiUrl || !gatewaySecret) {
    return json({ error: 'Gateway is not configured.' }, 503);
  }

  let ttl: number;
  try {
    ttl = getCacheTtl();
  } catch {
    return json({ error: 'Gateway cache configuration is invalid.' }, 500);
  }

  const cacheKey = `${idSlug}:${await digest(vaultKey)}`;
  const cached = responseCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return json({ env: cached.env });
  }
  if (cached) responseCache.delete(cacheKey);

  let pending = inFlightRequests.get(cacheKey);
  if (!pending) {
    pending = fetchVaultEnv(idSlug, vaultKey, apiUrl, gatewaySecret);
    inFlightRequests.set(cacheKey, pending);
  }

  let result: GatewayResult;
  try {
    result = await pending;
  } finally {
    if (inFlightRequests.get(cacheKey) === pending) {
      inFlightRequests.delete(cacheKey);
    }
  }

  if (result.status !== 200) {
    responseCache.delete(cacheKey);
    return json({ error: result.error }, result.status);
  }

  if (responseCache.size >= MAX_CACHE_ENTRIES) {
    const oldestCacheKey = responseCache.keys().next().value;
    if (oldestCacheKey) responseCache.delete(oldestCacheKey);
  }
  responseCache.set(cacheKey, { env: result.env, expiresAt: Date.now() + ttl });
  return json({ env: result.env });
}
