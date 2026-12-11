import { createApp } from './app.js';
import { env } from './config/env.js';
import { logger } from './lib/logger.js';
import { closeAllSeatStreams } from './modules/live/live.routes.js';
import type { Runtime } from './runtime.js';

export interface ApiHandle {
  /** Stops accepting connections and waits for in-flight requests. Does not close the runtime or pool. */
  close(): Promise<void>;
}

/** Starts the HTTP API on env.PORT using the caller's runtime (server.ts alone, or all.ts). */
export function startApi(runtime: Runtime): ApiHandle {
  const server = createApp({ redis: runtime.redis, queues: runtime.queues }).listen(env.PORT, () => {
    logger.info({ port: env.PORT, env: env.NODE_ENV, paymentProvider: env.PAYMENT_PROVIDER }, 'api listening');
  });

  // Keep-alive must outlive the load balancer's idle timeout to avoid 502s on reused sockets.
  server.keepAliveTimeout = 65_000;

  return {
    close() {
      return new Promise<void>((resolve, reject) => {
        // SSE streams never end on their own; close them so server.close() can finish.
        // Clients reconnect (EventSource retry) to another instance and get a fresh snapshot.
        closeAllSeatStreams();
        server.close((err) => {
          if (err) reject(err);
          else resolve();
        });
        server.closeIdleConnections();
      });
    },
  };
}
