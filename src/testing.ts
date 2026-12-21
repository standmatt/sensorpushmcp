/** Test helpers: an app on an in-memory database, a fixed clock and a fake SensorPush. */
import type { InjectOptions, LightMyRequestResponse } from 'fastify';
import { buildApp, type App } from './app';
import { hashKey } from './auth';
import type { ServerConfig } from './config';
import { openDb } from './db';
import type {
  ApiGateway,
  ApiSample,
  ApiSamples,
  ApiSensor,
  SamplesRequest,
  SensorPushApi,
} from './sensorpush';
import { DEFAULT_SYNC } from './sync';

/** Noon in New York on 2026-12-15. */
export const T0 = Date.parse('2026-12-15T17:00:00.000Z');
export const MIN = 60_000;
export const HOUR = 3_600_000;
export const DAY = 86_400_000;

export const MCP_KEY = 'm'.repeat(64);

/**
 * In-memory SensorPush: sensors, gateways and a per-sensor list of samples.
 * `samples()` behaves as documented: [startTime, stopTime), filled from the
 * oldest, at most `limit` per sensor, returned newest first. `active` is a
 * filter, as in the real API: unset/true = only active sensors, false = ONLY
 * inactive ones (the bug the first deploy hit).
 */
export class FakeApi implements SensorPushApi {
  sensorMap: Record<string, ApiSensor> = {
    'A.1': { id: 'A.1', name: 'Freezer', type: 'HT1', battery_voltage: 2.9, rssi: -60 },
    'B.2': { id: 'B.2', name: 'Living Room', type: 'HTP.xw', battery_voltage: 3.0, rssi: -50 },
    'C.3': { id: 'C.3', name: 'Old Shed', type: 'HT1', active: false },
  };
  gatewayMap: Record<string, ApiGateway> = {
    Home: { name: 'Home', last_seen: new Date(T0).toISOString(), version: '1.2' },
  };
  data: Record<string, ApiSample[]> = { 'A.1': [], 'B.2': [], 'C.3': [] };
  calls: { endpoint: string; req?: SamplesRequest }[] = [];
  failNext: Error | null = null;
  /** Make the next window call (limit > 1, not a probe) truncated with this last_time. */
  truncateAt: number | null = null;

  async sensors() {
    this.calls.push({ endpoint: 'sensors' });
    return Object.fromEntries(Object.entries(this.sensorMap).filter(([, s]) => s.active !== false));
  }
  async gateways() {
    this.calls.push({ endpoint: 'gateways' });
    return this.gatewayMap;
  }
  async samples(req: SamplesRequest): Promise<ApiSamples> {
    this.calls.push({ endpoint: 'samples', req });
    if (this.failNext) {
      const e = this.failNext;
      this.failNext = null;
      throw e;
    }
    const start = Date.parse(req.startTime!);
    let stop = Date.parse(req.stopTime!);
    const truncated = this.truncateAt !== null && req.limit > 1;
    if (truncated && this.truncateAt !== null) {
      stop = this.truncateAt;
      this.truncateAt = null;
    }
    const sensors: Record<string, ApiSample[]> = {};
    const wantActive = req.active ?? true;
    for (const [id, list] of Object.entries(this.data)) {
      if ((this.sensorMap[id]?.active !== false) !== wantActive) continue;
      sensors[id] = list
        .filter((s) => {
          const t = Date.parse(s.observed);
          return t >= start && t < stop;
        })
        .sort((a, b) => Date.parse(a.observed) - Date.parse(b.observed))
        .slice(0, req.limit)
        .reverse();
    }
    return { sensors, truncated, last_time: new Date(stop).toISOString(), status: 'OK' };
  }

  /** One sample per `everyMs` for a sensor over [from, to). */
  fill(
    id: string,
    from: number,
    to: number,
    everyMs: number,
    f: (t: number) => Partial<ApiSample>,
  ) {
    for (let t = from; t < to; t += everyMs) {
      this.data[id]!.push({ observed: new Date(t).toISOString(), ...f(t) });
    }
  }
}

export interface Harness {
  app: App;
  api: FakeApi;
  clock: { t: number };
  mcp(
    method: string,
    params?: object,
    headers?: Record<string, string>,
  ): Promise<LightMyRequestResponse>;
  tool(name: string, args?: object): Promise<{ isError?: boolean; data: unknown; text: string }>;
}

export function setup(
  config: Partial<ServerConfig> = {},
  opts: { api?: FakeApi | null } = {},
): Harness {
  const clock = { t: T0 };
  const api = opts.api === undefined ? new FakeApi() : opts.api;
  const app = buildApp({
    db: openDb(':memory:'),
    now: () => clock.t,
    api,
    autoSync: false,
    config: {
      production: false,
      mcpKeyHash: hashKey(MCP_KEY),
      publicHost: 'sensors.example.com',
      timeZone: 'America/New_York',
      maxFailedAuth: 3,
      lockoutMs: 15 * MIN,
      sensorpushEmail: '',
      sensorpushPassword: '',
      minCallGapMs: 0,
      sync: { ...DEFAULT_SYNC, backfillDays: 30 },
      ...config,
    },
  });
  const h: Harness = {
    app,
    api: api ?? new FakeApi(),
    clock,
    mcp(method, params = {}, headers = { authorization: `Bearer ${MCP_KEY}` }) {
      const req: InjectOptions = {
        method: 'POST',
        url: '/mcp',
        headers: {
          accept: 'application/json, text/event-stream',
          'content-type': 'application/json',
          ...headers,
        },
        payload: { jsonrpc: '2.0', id: 1, method, params },
      };
      return app.inject(req);
    },
    async tool(name, args = {}) {
      const res = await h.mcp('tools/call', { name, arguments: args });
      expect(res.statusCode).toBe(200);
      const r = res.json().result as { isError?: boolean; content: { text: string }[] };
      const text = r.content[0]!.text;
      let data: unknown = null;
      try {
        data = JSON.parse(text);
      } catch {
        // tool errors are plain text
      }
      return { isError: r.isError, data, text };
    },
  };
  return h;
}

/** Fill both fake sensors with a sample a minute for `days` before now and sync. */
export async function seeded(days = 3, config: Partial<ServerConfig> = {}) {
  const h = setup(config);
  h.api.fill('A.1', T0 - days * DAY, T0, MIN, (t) => ({
    // Freezer at 0 °F, with a 2-hour warm spell (15 °F) a day before now.
    temperature: t >= T0 - DAY && t < T0 - DAY + 2 * HOUR ? 15 : 0,
    humidity: 40,
  }));
  h.api.fill('B.2', T0 - days * DAY, T0, MIN, (t) => ({
    temperature: 68 + ((t / MIN) % 10) / 10,
    humidity: 45,
    barometric_pressure: 29.9,
  }));
  const r = await h.app.sync!.runOnce();
  expect(r.ok).toBe(true);
  return h;
}
