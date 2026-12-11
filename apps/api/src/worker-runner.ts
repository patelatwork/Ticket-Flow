import { createServer, type Server } from 'node:http';
import { UnrecoverableError, Worker, type Job } from 'bullmq';
import { env } from './config/env.js';
import { pool } from './db/pool.js';
import { logger as rootLogger } from './lib/logger.js';
import { jobDuration, jobLatency, jobsDeadLettered, registerBookingMetrics, registerQueueMetrics, registry } from './lib/metrics.js';
import { moveToDeadLetter } from './modules/admin/dlq.service.js';
import { mockConfigFromEnv } from './modules/payments/providers/registry.js';
import { createRedis } from './queues/connection.js';
import { JOBS, QUEUE_NAMES, WORKER_CONFIG, type QueueName } from './queues/definitions.js';
import type { Runtime } from './runtime.js';
import { startOutboxRelay } from './workers/outbox-relay.js';
import { createProcessor } from './workers/processors.js';

const logger = rootLogger.child({ process: 'worker' });

export interface WorkerOptions {
  /**
   * Serve /metrics and /health on WORKER_METRICS_PORT. Off when the worker shares a process
   * with the API, which already serves the same metrics registry on its own port.
   */
  metricsServer: boolean;
}

export interface WorkerHandle {
  /** Stops taking new work and waits for in-flight jobs. Does not close the runtime or pool. */
  close(): Promise<void>;
}

function isFinalFailure(job: Job, err: Error): boolean {
  return err instanceof UnrecoverableError || err.name === 'UnrecoverableError' || job.attemptsMade >= (job.opts.attempts ?? 1);
}

/**
 * BullMQ consumers for every queue, the outbox relay, and the repeatable-job schedulers.
 * Uses the caller's runtime, so it can run alone (worker.ts) or next to the API (all.ts).
 */
export function startWorker(runtime: Runtime, options: WorkerOptions): WorkerHandle {
  const { queues } = runtime;
  const mockConfig = mockConfigFromEnv();
  const deps = {
    queues,
    mockDelivery: {
      store: runtime.mockStore,
      config: mockConfig,
      post: async (body: string, headers: Record<string, string>) => {
        const res = await fetch(`${env.API_BASE_URL}/webhooks/payments/mock`, {
          method: 'POST',
          body,
          headers,
          signal: AbortSignal.timeout(10_000),
        });
        return res.status;
      },
    },
  };

  const workers = QUEUE_NAMES.filter((name): name is Exclude<QueueName, 'dlq'> => name !== 'dlq').map((name) => {
    const config = WORKER_CONFIG[name];
    const worker = new Worker(name, createProcessor(name, deps), {
      connection: createRedis('worker'),
      prefix: env.QUEUE_PREFIX,
      concurrency: config.concurrency,
      ...(config.limiter ? { limiter: config.limiter } : {}),
      // A job whose worker died is re-delivered after the lock expires (stalled job check).
      lockDuration: 60_000,
      maxStalledCount: 2,
    });

    worker.on('active', (job) => {
      const dueAt = job.timestamp + (job.opts.delay ?? 0);
      jobLatency.observe({ queue: name, job: job.name }, Math.max(0, Date.now() - dueAt) / 1000);
    });
    worker.on('completed', (job) => {
      if (job.processedOn && job.finishedOn) {
        jobDuration.observe({ queue: name, job: job.name, outcome: 'completed' }, (job.finishedOn - job.processedOn) / 1000);
      }
    });
    worker.on('failed', (job, err) => {
      if (!job) return;
      if (job.processedOn) jobDuration.observe({ queue: name, job: job.name, outcome: 'failed' }, (Date.now() - job.processedOn) / 1000);
      const final = isFinalFailure(job, err);
      logger[final ? 'error' : 'warn']({ err, queue: name, job: job.name, jobId: job.id, attempt: job.attemptsMade }, final ? 'job failed permanently' : 'job failed; will retry');
      if (!final) return;
      jobsDeadLettered.inc({ queue: name, job: job.name });
      moveToDeadLetter(queues, job, name, err.message).catch((dlqErr: unknown) => {
        logger.error({ err: dlqErr, jobId: job.id }, 'could not move job to DLQ');
      });
    });
    worker.on('error', (err) => {
      logger.error({ err, queue: name }, 'worker error');
    });
    return worker;
  });

  const relay = startOutboxRelay(pool, {
    enqueue: async ({ name, data, jobId, delayMs }) => {
      await queues.get(JOBS[name].queue).add(name, data, { jobId, delay: delayMs });
    },
  });

  async function upsertSchedulers(): Promise<void> {
    await queues
      .get('payments')
      .upsertJobScheduler('payment-reconciliation', { every: 5 * 60_000 }, { name: 'payment-reconciliation', data: {} });
    // 00:30 UTC: yesterday's numbers are final by then.
    await queues
      .get('reports')
      .upsertJobScheduler('daily-sales-report', { pattern: '30 0 * * *', tz: 'UTC' }, { name: 'daily-sales-report-fanout', data: {} });
  }
  upsertSchedulers()
    .then(() => {
      logger.info('job schedulers registered');
    })
    .catch((err: unknown) => {
      logger.error({ err }, 'failed to register job schedulers');
    });

  registerBookingMetrics();
  registerQueueMetrics(queues);

  let metricsServer: Server | undefined;
  if (options.metricsServer) {
    metricsServer = createServer((req, res) => {
      if (req.url === '/metrics') {
        registry
          .metrics()
          .then((body) => {
            res.writeHead(200, { 'content-type': registry.contentType }).end(body);
          })
          .catch((err: unknown) => {
            logger.error({ err }, 'metrics collection failed');
            res.writeHead(500).end();
          });
        return;
      }
      if (req.url === '/health') {
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ status: 'ok', workers: workers.length }));
        return;
      }
      res.writeHead(404).end();
    });
    metricsServer.listen(env.WORKER_METRICS_PORT);
  }
  logger.info(
    { queues: workers.map((w) => w.name), metricsPort: options.metricsServer ? env.WORKER_METRICS_PORT : null, mock: mockConfig },
    'worker started',
  );

  return {
    async close() {
      // Stop taking new work first, then let in-flight jobs finish (Worker.close waits for them).
      await relay.stop();
      await Promise.allSettled(workers.map((w) => w.close()));
      metricsServer?.close();
    },
  };
}
