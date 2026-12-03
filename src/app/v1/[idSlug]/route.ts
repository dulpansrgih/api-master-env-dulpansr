import { createHash } from 'node:crypto';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type VaultEnv = Record<string, string>;
type ProjectStatus = {
  service: string;
  project: string;
  status: 'pending_confirmation' | 'active' | 'disabled';
  active: boolean;
  confirmed: boolean;
  confirmedAt: string | null;
  message: string;
};
type DomainConfig = {
  appOrigin: string;
};
type GatewayResult =
  | { status: 200; env: VaultEnv; domainConfig: DomainConfig; projectStatus: ProjectStatus }
  | { status: 401 | 403 | 404 | 502; error: string };

interface CacheEntry {
  env: VaultEnv;
  domainConfig: DomainConfig;
  projectStatus: ProjectStatus;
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

function isProjectStatus(value: unknown): value is ProjectStatus {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const status = value as Partial<ProjectStatus>;
  return status.service === 'Dulpansr Environment Vault'
    && typeof status.project === 'string'
    && ['pending_confirmation', 'active', 'disabled'].includes(status.status ?? '')
    && typeof status.active === 'boolean'
    && typeof status.confirmed === 'boolean'
    && (status.confirmedAt === null || typeof status.confirmedAt === 'string')
    && typeof status.message === 'string';
}

function isDomainConfig(value: unknown): value is DomainConfig {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const appOrigin = (value as Partial<DomainConfig>).appOrigin;
  if (typeof appOrigin !== 'string') return false;

  try {
    const url = new URL(appOrigin);
    if (
      url.origin !== appOrigin
      || url.username
      || url.password
      || url.pathname !== '/'
      || url.search
      || url.hash
    ) return false;
    if (process.env.NODE_ENV === 'production') {
      return url.protocol === 'https:' && !url.port;
    }
    return url.protocol === 'http:'
      && ['localhost', '127.0.0.1'].includes(url.hostname)
      && Boolean(url.port);
  } catch {
    return false;
  }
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

async function fetchProjectStatus(
  idSlug: string,
  apiUrl: string,
  gatewaySecret: string,
): Promise<{ status: 200; projectStatus: ProjectStatus } | { status: 404 | 502; error: string }> {
  let upstream: Response;
  try {
    upstream = await fetch(`${apiUrl.replace(/\/+$/, '')}/${encodeURIComponent(idSlug)}`, {
      headers: { Authorization: `Bearer ${gatewaySecret}` },
      cache: 'no-store',
      signal: AbortSignal.timeout(5000),
    });
  } catch {
    return { status: 502, error: 'Master vault is unavailable.' };
  }

  if (upstream.status === 404) return { status: 404, error: 'Project not found.' };
  if (!upstream.ok) return { status: 502, error: 'Master vault returned an unexpected response.' };

  let body: unknown;
  try {
    body = await upstream.json();
  } catch {
    return { status: 502, error: 'Master vault returned an invalid response.' };
  }
  if (!isProjectStatus(body)) {
    return { status: 502, error: 'Master vault returned an invalid project status.' };
  }
  return { status: 200, projectStatus: body };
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
  const projectStatus = body && typeof body === 'object' && 'projectStatus' in body
    ? body.projectStatus
    : null;
  const domainConfig = body && typeof body === 'object' && 'domainConfig' in body
    ? body.domainConfig
    : null;
  if (!isVaultEnv(env) || !isDomainConfig(domainConfig) || !isProjectStatus(projectStatus)) {
    return { status: 502, error: 'Master vault returned an invalid environment object.' };
  }
  return { status: 200, env, domainConfig, projectStatus };
}

export async function GET(
  request: Request,
  context: { params: Promise<{ idSlug: string }> },
) {
  const { idSlug } = await context.params;
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)+$/.test(idSlug)) {
    return json({ error: 'Invalid project identifier.' }, 400);
  }

  const apiUrl = process.env.MASTER_VAULT_API_URL;
  const gatewaySecret = process.env.GATEWAY_INTERNAL_SECRET;
  if (!apiUrl || !gatewaySecret) {
    return json({ error: 'Gateway is not configured.' }, 503);
  }

  if (!request.headers.has('x-env-vault-key')) {
    const result = await fetchProjectStatus(idSlug, apiUrl, gatewaySecret);
    if (result.status !== 200) return json({ error: result.error }, result.status);
    return json(result.projectStatus);
  }

  const vaultKey = request.headers.get('x-env-vault-key') ?? '';
  if (vaultKey.length < 32 || vaultKey.length > 512) {
    return json({ error: 'Unauthorized.' }, 401);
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
    return json({
      env: cached.env,
      domainConfig: cached.domainConfig,
      projectStatus: cached.projectStatus,
    });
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
  responseCache.set(cacheKey, {
    env: result.env,
    domainConfig: result.domainConfig,
    projectStatus: result.projectStatus,
    expiresAt: Date.now() + ttl,
  });
  return json({
    env: result.env,
    domainConfig: result.domainConfig,
    projectStatus: result.projectStatus,
  });
}
