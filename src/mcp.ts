/**
 * The Claude connector: an MCP server served statelessly at /mcp by routes.ts (a
 * fresh server + transport per request, so nothing is kept between calls).
 *
 * Every tool reads the local copy in SQLite; only sync_now reaches SensorPush.
 * Nothing changes SensorPush itself (no alert or tag edits).
 */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { HttpError } from './http';
import { MEASURES, type Measure } from './sensorpush';
import { INTERVALS, MAX_POINTS, type Interval, type Store } from './store';
import type { SyncJob } from './sync';

const INSTRUCTIONS =
  "Read Matt's SensorPush temperature/humidity sensors from a local copy that syncs " +
  'every few minutes. Start with list_sensors for current conditions and sensor names. ' +
  'Sensors can be named by id or (partial) name. Times are local (America/New_York by ' +
  'default) with their UTC offset; from/to take YYYY-MM-DD, an ISO date-time, or a ' +
  'duration before now such as 24h or 7d. Temperature is °F, humidity %RH. For trends ' +
  'use get_readings with interval "auto"; for highs/lows use get_stats; for "how long ' +
  'was it above/below X" use find_excursions. If data looks stale, check sync_status.';

function result(data: unknown): CallToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(data) }] };
}

/** Turn our 4xx errors into tool errors Claude can read; rethrow anything else. */
async function run(fn: () => unknown): Promise<CallToolResult> {
  try {
    return result(await fn());
  } catch (err) {
    if (err instanceof HttpError && err.statusCode < 500) {
      return { isError: true, content: [{ type: 'text', text: err.message }] };
    }
    throw err;
  }
}

const sensorsArg = z
  .array(z.string().min(1).max(100))
  .max(50)
  .optional()
  .describe('Sensor names or ids (partial names work). Omit for all sensors.');
const fromArg = z
  .string()
  .max(40)
  .optional()
  .describe('Start: YYYY-MM-DD, ISO date-time, or a duration before now like "24h", "7d".');
const toArg = z
  .string()
  .max(40)
  .optional()
  .describe('End (exclusive; a YYYY-MM-DD includes that whole day). Defaults to now.');
const measureEnum = z.enum(MEASURES as [Measure, ...Measure[]]);
const measuresArg = z
  .array(measureEnum)
  .max(MEASURES.length)
  .optional()
  .describe('Defaults to temperature and humidity.');

const DEFAULT_MEASURES: Measure[] = ['temperature', 'humidity'];
const SYNC_WAIT_MS = 45_000;

export function createMcpServer(store: Store, sync: SyncJob | null): McpServer {
  const server = new McpServer(
    { name: 'sensorpush', version: '1.0.0' },
    { instructions: INSTRUCTIONS },
  );

  server.registerTool(
    'list_sensors',
    {
      title: 'List sensors',
      description:
        'Every sensor with its latest reading, battery voltage, signal, alert settings and ' +
        'whether it is stale (no reading for over an hour).',
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    async () => run(() => ({ now: store.iso(store.now()), sensors: store.listSensors() })),
  );

  server.registerTool(
    'get_readings',
    {
      title: 'Get readings',
      description:
        'Readings over a time range, raw or averaged per interval (with min/max per bucket). ' +
        `At most ${MAX_POINTS} points per call; "auto" picks an interval that fits.`,
      inputSchema: {
        sensors: sensorsArg,
        from: fromArg,
        to: toArg,
        interval: z
          .enum(['auto', 'raw', ...(Object.keys(INTERVALS) as (keyof typeof INTERVALS)[])])
          .optional()
          .describe('Bucket size; buckets line up with local time. Default auto.'),
        measures: measuresArg,
      },
      annotations: { readOnlyHint: true },
    },
    async ({ sensors, from, to, interval, measures }) =>
      run(() =>
        store.readings({
          sensors: store.resolveSensors(sensors),
          range: store.range(from, to),
          interval: (interval ?? 'auto') as Interval,
          measures: measures ?? DEFAULT_MEASURES,
        }),
      ),
  );

  server.registerTool(
    'get_stats',
    {
      title: 'Get stats',
      description:
        'Average, minimum and maximum (with when they happened) per sensor over a time range.',
      inputSchema: { sensors: sensorsArg, from: fromArg, to: toArg, measures: measuresArg },
      annotations: { readOnlyHint: true },
    },
    async ({ sensors, from, to, measures }) =>
      run(() =>
        store.stats({
          sensors: store.resolveSensors(sensors),
          range: store.range(from, to),
          measures: measures ?? DEFAULT_MEASURES,
        }),
      ),
  );

  server.registerTool(
    'find_excursions',
    {
      title: 'Find excursions',
      description:
        'Periods when one sensor was above or below a threshold (e.g. freezer above 10 °F), ' +
        'longest first, with total time in that condition. Give exactly one of above/below.',
      inputSchema: {
        sensor: z.string().min(1).max(100).describe('Sensor name or id'),
        measure: measureEnum.optional().describe('Default temperature'),
        above: z.number().optional(),
        below: z.number().optional(),
        from: fromArg,
        to: toArg,
        max_gap_minutes: z
          .number()
          .int()
          .min(1)
          .max(24 * 60)
          .optional()
          .describe('Readings this close together count as one period. Default 15.'),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ sensor, measure, above, below, from, to, max_gap_minutes }) =>
      run(() => {
        const [s] = store.resolveSensors([sensor]);
        return store.excursions({
          sensor: s!,
          range: store.range(from ?? '7d', to),
          measure: measure ?? 'temperature',
          above,
          below,
          maxGapMs: max_gap_minutes === undefined ? undefined : max_gap_minutes * 60_000,
        });
      }),
  );

  server.registerTool(
    'list_gateways',
    {
      title: 'List gateways',
      description: 'SensorPush gateways and when each was last seen.',
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    async () => run(() => ({ gateways: store.listGateways() })),
  );

  server.registerTool(
    'sync_status',
    {
      title: 'Sync status',
      description:
        'The current time, the last sync (and any error), and how much history each sensor has.',
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    async () => run(() => ({ syncing_enabled: sync !== null, ...store.syncStatus() })),
  );

  server.registerTool(
    'sync_now',
    {
      title: 'Sync now',
      description:
        'Pull the newest data from SensorPush now instead of waiting for the next sync ' +
        '(normally every 5 minutes). Waits up to 45 s for it to finish.',
      inputSchema: {},
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    },
    async () =>
      run(async () => {
        if (!sync) return { started: false, message: 'Syncing is off (no SensorPush login set).' };
        const done = sync.requestRun();
        if (!done) {
          return {
            started: false,
            message: 'Synced less than 2 minutes ago; the data is current. See sync_status.',
          };
        }
        const timeout = new Promise<null>((resolve) =>
          setTimeout(() => resolve(null), SYNC_WAIT_MS).unref(),
        );
        const r = await Promise.race([done, timeout]);
        if (r === null) return { started: true, finished: false, message: 'Still running.' };
        return {
          finished: true,
          ok: r.ok,
          samples_added: r.samplesAdded,
          synced_through: r.syncedThrough === null ? null : store.iso(r.syncedThrough),
          error: r.error,
        };
      }),
  );

  return server;
}
