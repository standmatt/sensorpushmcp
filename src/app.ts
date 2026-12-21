import Fastify, { type FastifyError, type FastifyInstance } from 'fastify';
import { configFromEnv, type ServerConfig } from './config';
import { openDb, type DB } from './db';
import { HttpError, type ApiErrorBody } from './http';
import { AttemptLimiter } from './limiter';
import { loggerOptions } from './logging';
import { registerMcpRoute } from './routes';
import { SensorPushClient, type SensorPushApi } from './sensorpush';
import { Store } from './store';
import { SyncJob } from './sync';

/** MCP requests are small JSON-RPC bodies. Caddy also caps at 64 KB. */
const BODY_LIMIT = 64 * 1024;

/**
 * Production only: the peers whose X-Forwarded-* headers are believed: the edge
 * Caddy on the private Docker `edge` network (same as MatCreator). Never `true`
 * or a hop count.
 */
export const TRUSTED_PROXIES = ['loopback', 'linklocal', 'uniquelocal'];

const SWEEP_INTERVAL_MS = 60 * 60 * 1000;

export interface BuildAppOptions {
  /** Tests pass `openDb(':memory:')` and own it; otherwise DATABASE_PATH is opened. */
  db?: DB;
  /** Clock in epoch milliseconds (tests inject one). */
  now?: () => number;
  /** Overrides for the env-derived config. */
  config?: Partial<ServerConfig>;
  /** SensorPush API (tests pass a fake). Default: a real client if a login is set. */
  api?: SensorPushApi | null;
  /** Start the background sync when the server starts listening. Default true. */
  autoSync?: boolean;
}

export interface App extends FastifyInstance {
  store: Store;
  sync: SyncJob | null;
}

export function buildApp(options: BuildAppOptions = {}): App {
  const config: ServerConfig = { ...configFromEnv(), ...options.config };
  const now = options.now ?? Date.now;
  const db = options.db ?? openDb();
  const ownsDb = !options.db;

  const app = Fastify({
    trustProxy: config.production ? TRUSTED_PROXIES : false,
    bodyLimit: BODY_LIMIT,
    logger: loggerOptions(config.production),
  });

  const store = new Store(db, config.timeZone, now);
  const api =
    options.api !== undefined
      ? options.api
      : config.sensorpushEmail && config.sensorpushPassword
        ? new SensorPushClient({
            email: config.sensorpushEmail,
            password: config.sensorpushPassword,
            minGapMs: config.minCallGapMs,
          })
        : null;
  const sync = api ? new SyncJob(store, api, config.sync, now, app.log) : null;
  if (!sync) app.log.warn('SENSORPUSH_EMAIL/SENSORPUSH_PASSWORD not set: syncing is off');

  const ctx = {
    config,
    store,
    sync,
    authLimiter: new AttemptLimiter({ max: config.maxFailedAuth, windowMs: config.lockoutMs, now }),
  };

  // JSON or nothing.
  app.removeContentTypeParser('text/plain');

  // HttpErrors carry their code; other 4xx (bad JSON, too large) are `bad_request`;
  // 5xx never leak internals.
  app.setErrorHandler((err: FastifyError, req, reply) => {
    if (err instanceof HttpError) {
      const body: ApiErrorBody = { error: err.code };
      if (err.publicMessage) body.message = err.publicMessage;
      return reply.code(err.statusCode).headers(err.headers).send(body);
    }
    const status = err.statusCode ?? 500;
    if (status >= 500) {
      req.log.error(err);
      return reply.code(500).send({ error: 'internal_error' } satisfies ApiErrorBody);
    }
    return reply
      .code(status)
      .send({ error: 'bad_request', message: err.message } satisfies ApiErrorBody);
  });

  app.setNotFoundHandler((_req, reply) =>
    reply.code(404).send({ error: 'not_found' } satisfies ApiErrorBody),
  );

  // No auth, no database: the deploy and restore scripts poll this.
  app.get('/api/health', async () => ({ ok: true }));

  registerMcpRoute(app, ctx);

  const timer = setInterval(() => ctx.authLimiter.prune(), SWEEP_INTERVAL_MS);
  timer.unref();
  if (sync && options.autoSync !== false) app.addHook('onListen', async () => sync.start());
  app.addHook('onClose', async () => {
    clearInterval(timer);
    sync?.stop();
    if (ownsDb) db.close();
  });

  return Object.assign(app, { store, sync });
}
