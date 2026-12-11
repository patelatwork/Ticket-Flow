/**
 * Single-process entry point for small hosts (e.g. Render's free plan: one web service, no
 * background workers, no pre-deploy step). Applies pending migrations, then runs the API
 * and the worker in this process on ONE shared runtime. Two runtimes would fight over
 * process-wide singletons such as the seat-change bus, which the API needs in subscriber mode.
 *
 * Migrations: node-pg-migrate takes an advisory lock, so concurrent boots are safe. A failed
 * migration exits non-zero before anything listens, so the deploy fails instead of going live.
 */
import { startApi } from './api-runner.js';
import { env } from './config/env.js';
import { closePool } from './db/pool.js';
import { runMigrations } from './db/migrations-runner.js';
import { logger } from './lib/logger.js';
import { createRuntime, ensureBucketInBackground } from './runtime.js';
import { startWorker } from './worker-runner.js';

try {
  const applied = await runMigrations(env.DATABASE_URL, 'up', (msg) => {
    logger.debug(msg);
  });
  logger.info({ applied }, applied.length ? 'migrations applied' : 'no migrations to apply');
} catch (err) {
  logger.error({ err }, 'migration failed; not starting');
  process.exit(1);
}

const runtime = createRuntime({ subscriber: true });
ensureBucketInBackground();
const api = startApi(runtime);
const worker = startWorker(runtime, { metricsServer: false });

let shuttingDown = false;
async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info({ signal }, 'shutting down: finishing jobs, then draining HTTP');
  // Render allows 30s between SIGTERM and SIGKILL by default.
  const forceExit = setTimeout(() => {
    logger.error('graceful shutdown timed out; forcing exit (unfinished jobs will be re-delivered as stalled)');
    process.exit(1);
  }, 25_000);
  forceExit.unref();

  // Worker first: an in-flight job (e.g. mock webhook delivery) may still call the API.
  const results = await Promise.allSettled([worker.close()]);
  results.push(...(await Promise.allSettled([api.close()])));
  results.push(...(await Promise.allSettled([runtime.close(), closePool()])));
  const failed = results.filter((r) => r.status === 'rejected');
  for (const r of failed) logger.error({ err: r.reason as unknown }, 'error during shutdown');
  logger.info('shutdown complete');
  process.exit(failed.length ? 1 : 0);
}

process.on('SIGTERM', () => {
  void shutdown('SIGTERM');
});
process.on('SIGINT', () => {
  void shutdown('SIGINT');
});
process.on('unhandledRejection', (reason) => {
  logger.fatal({ err: reason }, 'unhandled promise rejection');
  process.exit(1);
});
