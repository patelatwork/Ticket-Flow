import { closePool } from './db/pool.js';
import { logger as rootLogger } from './lib/logger.js';
import { createRuntime, ensureBucketInBackground } from './runtime.js';
import { startWorker } from './worker-runner.js';

/**
 * The standalone worker process: BullMQ consumers, the outbox relay and the schedulers.
 * Separate from the API so each scales independently. (all.ts runs both in one process.)
 */
const logger = rootLogger.child({ process: 'worker' });
const runtime = createRuntime({ subscriber: false });
ensureBucketInBackground();
const worker = startWorker(runtime, { metricsServer: true });

let shuttingDown = false;
async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info({ signal }, 'worker shutting down: finishing active jobs');
  const forceExit = setTimeout(() => {
    logger.error('worker shutdown timed out; forcing exit (unfinished jobs will be re-delivered as stalled)');
    process.exit(1);
  }, 30_000);
  forceExit.unref();

  await worker.close();
  await Promise.allSettled([runtime.close(), closePool()]);
  logger.info('worker shutdown complete');
  process.exit(0);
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
