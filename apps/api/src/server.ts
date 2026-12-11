import { startApi } from './api-runner.js';
import { closePool } from './db/pool.js';
import { logger } from './lib/logger.js';
import { createRuntime } from './runtime.js';

/** The standalone API process. (all.ts runs the API and the worker in one process.) */
const runtime = createRuntime({ subscriber: true });
const api = startApi(runtime);

let shuttingDown = false;
function shutdown(signal: string): void {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info({ signal }, 'shutting down: draining connections');

  const forceExit = setTimeout(() => {
    logger.error('graceful shutdown timed out; forcing exit');
    process.exit(1);
  }, 15_000);
  forceExit.unref();

  let failed = false;
  void api
    .close()
    .catch((err: unknown) => {
      failed = true;
      logger.error({ err }, 'error closing http server');
    })
    .then(() => Promise.allSettled([runtime.close(), closePool()]))
    .then((results) => {
      for (const r of results) if (r.status === 'rejected') logger.error({ err: r.reason as unknown }, 'error during shutdown');
    })
    .finally(() => {
      logger.info('shutdown complete');
      process.exit(failed ? 1 : 0);
    });
}

process.on('SIGTERM', () => {
  shutdown('SIGTERM');
});
process.on('SIGINT', () => {
  shutdown('SIGINT');
});
process.on('unhandledRejection', (reason) => {
  logger.fatal({ err: reason }, 'unhandled promise rejection');
  process.exit(1);
});
