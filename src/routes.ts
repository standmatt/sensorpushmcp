import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { matchKey } from './auth';
import type { ServerConfig } from './config';
import { HttpError } from './http';
import type { AttemptLimiter } from './limiter';
import { createMcpServer } from './mcp';
import type { Store } from './store';
import type { SyncJob } from './sync';

export interface RouteContext {
  store: Store;
  sync: SyncJob | null;
  config: ServerConfig;
  /** Bad connector keys per client IP. */
  authLimiter: AttemptLimiter;
}

/**
 * A request whose key didn't match. Repeated bad keys from one IP get 429s for
 * the lockout window; before that, a plain 401.
 *
 * A valid key is never locked out: the check only runs after a key fails, so
 * someone sharing an IP with Claude's servers (which every connector uses) can't
 * lock Matt's connector out by sending wrong keys. Guessing the key is
 * infeasible regardless (256 random bits).
 */
function rejectBadKey(req: FastifyRequest, limiter: AttemptLimiter): never {
  if (limiter.isLimited(req.ip)) {
    const retry = Math.ceil(limiter.retryAfterMs(req.ip) / 1000);
    throw new HttpError(429, 'rate_limited', 'Too many requests', { 'Retry-After': String(retry) });
  }
  limiter.record(req.ip);
  throw new HttpError(401, 'unauthorized');
}

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * The key a request carries: `Authorization: Bearer <key>` (what MCP clients
 * normally send) or `X-API-Key: <key>`.
 */
function presentedKey(req: FastifyRequest): string | undefined {
  const auth = req.headers.authorization;
  if (typeof auth === 'string') {
    const m = /^Bearer\s+(\S+)\s*$/i.exec(auth);
    return m ? m[1] : undefined;
  }
  const header = req.headers['x-api-key'];
  return typeof header === 'string' ? header : undefined;
}

/**
 * The Claude connector at /mcp, with its own key (SP_MCP_KEY_HASH) sent as a
 * request header that the connector settings store, so no secret is in the URL.
 */
export function registerMcpRoute(app: FastifyInstance, ctx: RouteContext): void {
  const { store, sync, config, authLimiter } = ctx;
  const mcpKeys = new Map([[config.mcpKeyHash, 'claude']]);

  const handler = async (req: FastifyRequest, reply: FastifyReply) => {
    if (config.mcpKeyHash === '') throw new HttpError(404, 'not_found');
    if (matchKey(presentedKey(req), mcpKeys) === null) rejectBadKey(req, authLimiter);

    // DNS-rebinding protection: only our public hostname (or local checks).
    if (config.publicHost && req.hostname !== config.publicHost && !LOCAL_HOSTS.has(req.hostname)) {
      throw new HttpError(403, 'forbidden');
    }
    const origin = req.headers.origin;
    if (origin !== undefined && origin !== `https://${config.publicHost}`) {
      throw new HttpError(403, 'forbidden');
    }

    // Stateless: a fresh server and transport per request.
    const server = createMcpServer(store, sync);
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    reply.hijack();
    reply.raw.on('close', () => {
      void transport.close();
      void server.close();
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req.raw, reply.raw, req.body);
    } catch (err) {
      req.log.error(err, 'MCP request failed');
      if (!reply.raw.headersSent) {
        reply.raw.writeHead(500, { 'content-type': 'application/json' });
        reply.raw.end(JSON.stringify({ error: 'internal_error' }));
      }
    }
  };

  app.route({ method: ['GET', 'POST', 'DELETE'], url: '/mcp', handler });
}
