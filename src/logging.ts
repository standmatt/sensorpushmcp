import type { FastifyRequest, FastifyServerOptions } from 'fastify';

/**
 * Pino options: never log keys, auth headers or bodies. The request log records
 * only method, URL, host and IP; `redact` is a second line of defence should
 * headers ever be logged.
 */
export function loggerOptions(production: boolean): FastifyServerOptions['logger'] {
  if (process.env.VITEST === 'true') return false;
  return {
    redact: {
      paths: [
        'req.headers["x-api-key"]',
        'req.headers.authorization',
        'headers["x-api-key"]',
        'headers.authorization',
      ],
      censor: '[redacted]',
    },
    serializers: {
      req(raw) {
        const req = raw as unknown as FastifyRequest;
        return { method: req.method, url: req.url, host: req.host, remoteAddress: req.ip };
      },
    },
    ...(production
      ? {}
      : {
          transport: {
            target: 'pino-pretty',
            options: { translateTime: 'HH:MM:ss', ignore: 'pid,hostname' },
          },
        }),
  };
}
