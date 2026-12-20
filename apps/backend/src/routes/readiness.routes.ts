import { type Request, type Response, Router } from 'express';
import { checkReadiness } from '../services/readiness.service';

const router = Router();

/**
 * Resolve the deployed application version from the environment.
 *
 * Falls back to `unknown` when no version metadata is present so the readiness
 * probe never fails solely due to a missing build-time variable.
 */
function resolveVersion(): string {
  return (
    process.env.APP_VERSION ??
    process.env.npm_package_version ??
    process.env.GIT_SHA ??
    'unknown'
  );
}

/**
 * GET /api/v1/readiness
 *
 * Readiness probe used by orchestrators (load balancers, Kubernetes, Docker
 * health checks) and post-deploy smoke tests to decide whether this instance
 * should receive traffic.
 *
 * Contract:
 * - **Liveness** (`/api/v1/health` or the dedicated liveness route) answers
 *   "is the process alive?" and must stay cheap: no downstream I/O, so a
 *   transient dependency outage never causes an orchestrator to restart a
 *   healthy process.
 * - **Readiness** (this endpoint) answers "can this instance serve critical
 *   traffic right now?" It probes the *required* dependencies (database and
 *   cache) with short, bounded timeouts. If any required dependency is
 *   unavailable the endpoint responds `503` so traffic is routed elsewhere,
 *   but the process is not restarted.
 * - **Optional dependencies** (SMTP, Stellar providers, etc.) are reported
 *   separately and never flip the overall readiness status to unhealthy.
 *
 * Responses are safe for public exposure: dependency endpoints, hostnames,
 * credentials, and raw error messages are redacted. Only a coarse status per
 * dependency (`up` / `down` / `degraded` / `skipped`) is returned.
 *
 * @openapi
 * /api/v1/readiness:
 *   get:
 *     tags: [Health]
 *     summary: API readiness probe (required dependencies)
 *     responses:
 *       200:
 *         description: Instance is ready to serve critical traffic
 *       503:
 *         description: One or more required dependencies are unavailable
 */
router.get('/readiness', async (_req: Request, res: Response) => {
  try {
    const result = await checkReadiness();

    res.status(result.ready ? 200 : 503).json({
      status: result.ready ? 'ready' : 'not_ready',
      service: 'rentars-api',
      version: resolveVersion(),
      timestamp: new Date().toISOString(),
      dependencies: result.dependencies,
      optional: result.optional,
    });
  } catch {
    // Never leak internal error details from the probe.
    res.status(503).json({
      status: 'not_ready',
      service: 'rentars-api',
      version: resolveVersion(),
      timestamp: new Date().toISOString(),
      dependencies: {},
      optional: {},
    });
  }
});

export default router;