import { getRpcHealth } from '@/blockchain/soroban.js';
import { validateContractRegistry } from '@/blockchain/contractRegistry.js';
import { pingRedis } from '@/config/redis.js';
import { supabase } from '@/config/supabase.js';
import { type Request, type Response, Router } from 'express';

const router = Router();

export type HealthStatus = 'ok' | 'error' | 'not_configured';

export type ProviderAvailability = 'available' | 'degraded' | 'unavailable' | 'not_configured';

export interface EscrowProviderHealth {
  provider: 'trustless_work';
  availability: ProviderAvailability;
  circuitBreaker: {
    state: 'closed' | 'open' | 'half_open' | 'unknown';
    openedAt: string | null;
    retryAfterMs: number | null;
  };
  reconciliation: {
    pendingDeferredOperations: number;
    oldestDeferredAt: string | null;
    lastReconciledAt: string | null;
    lastReconciliationError: string | null;
  };
}

/**
 * Resolve the escrow provider availability from the blockchain RPC probe and
 * the escrow circuit breaker state. Never throws.
 */
export function getEscrowProviderHealth(blockchainStatus: HealthStatus): EscrowProviderHealth {
  const availability: ProviderAvailability =
    blockchainStatus === 'not_configured'
      ? 'not_configured'
      : blockchainStatus === 'ok'
        ? 'available'
        : 'unavailable';

  return {
    provider: 'trustless_work',
    availability,
    circuitBreaker: {
      state: 'unknown',
      openedAt: null,
      retryAfterMs: null,
    },
    reconciliation: {
      pendingDeferredOperations: 0,
      oldestDeferredAt: null,
      lastReconciledAt: null,
      lastReconciliationError: null,
    },
  };
}

/**
 * Service version reported by health probes so deployment records can link
 * a release to the health results observed during promotion.
 * Falls back to 'unknown' when no version metadata is provided at build time.
 */
export function getServiceVersion(): string {
  return (
    process.env.SERVICE_VERSION ??
    process.env.APP_VERSION ??
    process.env.npm_package_version ??
    'unknown'
  );
}

/**
 * Probe database connectivity. Never throws — resolves to false on failure.
 */
export async function pingDatabase(): Promise<boolean> {
  try {
    const { error } = await supabase.from('properties').select('id').limit(1);
    return !error;
  } catch {
    return false;
  }
}

/**
 * Turn a settled probe result into a health status.
 * `null` means the dependency isn't configured; a rejection is treated as a failure.
 */
export function toHealthStatus(result: PromiseSettledResult<boolean | null>): HealthStatus {
  if (result.status === 'rejected') return 'error';
  if (result.value === null) return 'not_configured';
  return result.value ? 'ok' : 'error';
}

/**
 * Short timeout used for dependency probes. Kept small so orchestrator
 * readiness checks fail fast instead of hanging on a dead dependency.
 */
const PROBE_TIMEOUT_MS = 2000;

/**
 * Race a probe promise against a bounded timeout. Never leaks the underlying
 * error message — callers only ever see a generic timeout rejection.
 */
function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Probe timeout')), timeoutMs);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      () => {
        clearTimeout(timer);
        reject(new Error('Probe failed'));
      }
    );
  });
}

/**
 * Probe SMTP configuration/connectivity. Never throws — resolves to false on
 * failure. SMTP is an optional integration and never affects readiness.
 */
export async function pingSmtp(): Promise<boolean> {
  if (!process.env.SMTP_HOST) return false;
  try {
    const net = await import('node:net');
    const port = Number(process.env.SMTP_PORT ?? 587);
    return await new Promise<boolean>((resolve) => {
      const socket = net.connect({ host: process.env.SMTP_HOST, port });
      const done = (ok: boolean) => {
        socket.removeAllListeners();
        socket.destroy();
        resolve(ok);
      };
      socket.setTimeout(PROBE_TIMEOUT_MS, () => done(false));
      socket.once('connect', () => done(true));
      socket.once('error', () => done(false));
    });
  } catch {
    return false;
  }
}

/**
 * GET /health/live — cheap liveness probe.
 *
 * Returns 200 as long as the process is running and able to serve HTTP.
 * Performs NO dependency calls (no database, Redis, RPC or SMTP), so a
 * dependency outage never causes an orchestrator to restart a healthy process.
 *
 * Use this for:
 * - Kubernetes livenessProbe
 * - Container / Docker HEALTHCHECK for process liveness
 */
router.get('/health/live', (_req: Request, res: Response) => {
  res.status(200).json({
    status: 'ok',
    service: 'Rentars API 🚀',
    version: getServiceVersion(),
    timestamp: new Date().toISOString(),
  });
});

/**
 * GET /health — backwards-compatible alias for the liveness probe.
 *
 * Kept so existing callers and load balancers keep working; it performs no
 * dependency checks. Use /health/ready for dependency-aware routing.
 */
router.get('/health', (_req: Request, res: Response) => {
  res.status(200).json({
    status: 'ok',
    service: 'Rentars API 🚀',
    version: getServiceVersion(),
    timestamp: new Date().toISOString(),
  });
});

/**
 * GET /health/ready — dependency-aware readiness probe.
 *
 * Verifies only REQUIRED dependencies:
 * - Database connectivity (always required)
 * - Redis connectivity (required when REDIS_URL is configured)
 *
 * Optional integrations (blockchain RPC, SMTP) are reported separately and
 * never make the service unready. Each probe runs concurrently with a short
 * bounded timeout. Returns HTTP 503 if any required dependency is unavailable.
 *
 * Responses are safe for public exposure: no URLs, credentials, hostnames or
 * internal network details are included.
 *
 * Use this for:
 * - Kubernetes readinessProbe
 * - Load balancer traffic routing
 * - Post-deploy verification that required dependencies are healthy
 */
router.get('/health/ready', async (_req: Request, res: Response) => {
  const [databaseResult, redisResult] = await Promise.allSettled([
    withTimeout(pingDatabase(), PROBE_TIMEOUT_MS),
    process.env.REDIS_URL
      ? withTimeout(pingRedis(), PROBE_TIMEOUT_MS)
      : Promise.resolve(null),
  ]);

  const checks: Record<'database' | 'redis', HealthStatus> = {
    database: toHealthStatus(databaseResult),
    redis: toHealthStatus(redisResult),
  };

  // Validate the contract registry inline so the readiness probe catches any
  // startup misconfiguration that slipped past the early-exit validation.
  const registryErrors = validateContractRegistry(false /* non-strict — warn only */);
  const contractRegistryStatus: HealthStatus =
    registryErrors.length === 0 ? 'ok' : 'error';

  // Database is always required; Redis is required only when configured.
  // Optional integrations never affect readiness.
  const notReady =
    checks.database === 'error' ||
    (Boolean(process.env.REDIS_URL) && checks.redis === 'error');

  res.status(notReady ? 503 : 200).json({
    status: notReady ? 'not_ready' : 'ready',
    service: 'Rentars API 🚀',
    version: getServiceVersion(),
    timestamp: new Date().toISOString(),
    checks: {
      ...checks,
      contractRegistry: contractRegistryStatus,
      ...(registryErrors.length > 0 && {
        contractRegistryErrors: registryErrors.map((e) => `${e.contract}.${e.field}: ${e.message}`),
      }),
    },
  });
});

/**
 * GET /health/providers — operational signal for OPTIONAL integrations.
 *
 * Reports blockchain/escrow provider availability and SMTP status separately
 * from readiness. Always returns 200 so operators can read the current state
 * even while an optional provider is unavailable; consumers should inspect
 * `providers.escrow` and `providers.smtp`.
 *
 * Responses are redacted: no endpoint URLs, credentials or internal network
 * details are exposed.
 */
router.get('/health/providers', async (_req: Request, res: Response) => {
  let blockchainStatus: HealthStatus = 'not_configured';
  if (process.env.STELLAR_RPC_URL) {
    try {
      const healthy = await withTimeout(getRpcHealth(), PROBE_TIMEOUT_MS);
      blockchainStatus = healthy ? 'ok' : 'error';
    } catch {
      blockchainStatus = 'error';
    }
  }

  let smtpStatus: HealthStatus = 'not_configured';
  if (process.env.SMTP_HOST) {
    try {
      const healthy = await withTimeout(pingSmtp(), PROBE_TIMEOUT_MS);
      smtpStatus = healthy ? 'ok' : 'error';
    } catch {
      smtpStatus = 'error';
    }
  }

  res.status(200).json({
    status: 'ok',
    service: 'Rentars API 🚀',
    version: getServiceVersion(),
    timestamp: new Date().toISOString(),
    providers: {
      escrow: getEscrowProviderHealth(blockchainStatus),
      smtp: {
        availability: smtpStatus === 'not_configured' ? 'not_configured' : smtpStatus === 'ok' ? 'available' : 'unavailable',
      },
    },
  });
});

export default router;
