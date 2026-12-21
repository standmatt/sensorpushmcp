/**
 * The sync job: pulls sensors, gateways and samples from SensorPush into SQLite
 * on a timer.
 *
 * Samples are fetched in windows of at most `windowDays` (so no sensor gets
 * near the per-call `limit`) from `start` up to the time the run began:
 *
 *   • first run: start = the oldest sample SensorPush has (findHistoryStart),
 *     so the backfill pulls the whole history; at least backfillDays back
 *   • later runs: start = the stored cursor − overlapMinutes, so samples that a
 *     gateway uploads late still land; re-fetched samples are ignored
 *   • once a day: start goes back deepResyncDays, to pick up anything a gateway
 *     buffered for longer (an outage, a sensor out of range)
 *
 * The cursor moves after every window, so a long backfill that's interrupted (a
 * deploy, an error, `maxPagesPerRun`) picks up where it stopped.
 */
import type { FastifyBaseLogger } from 'fastify';
import { MEASURES, type ApiSamples, type SensorPushApi } from './sensorpush';
import type { Store } from './store';

export interface SyncConfig {
  intervalMs: number;
  /**
   * The backfill goes back to the oldest sample SensorPush has; this is only the
   * minimum, used too if that can't be found.
   */
  backfillDays: number;
  overlapMs: number;
  deepResyncDays: number;
  metadataEveryMs: number;
  windowDays: number;
  /** Samples per sensor per call. */
  limit: number;
  /** Sample calls per run; the next run carries on. */
  maxPagesPerRun: number;
}

export const DEFAULT_SYNC: SyncConfig = {
  intervalMs: 5 * 60_000,
  backfillDays: 365,
  overlapMs: 2 * 3_600_000,
  deepResyncDays: 7,
  metadataEveryMs: 15 * 60_000,
  windowDays: 5,
  limit: 10_000,
  maxPagesPerRun: 200,
};

const DAY = 86_400_000;
/** Where the search for the oldest sample starts: before SensorPush existed. */
export const HISTORY_FLOOR = Date.UTC(2014, 0, 1);
/** Probe calls findHistoryStart may make (each covers what the API allows). */
const MAX_PROBES = 20;
const MAX_BACKOFF_MS = 60 * 60_000;
export const SYNC_NOW_COOLDOWN_MS = 2 * 60_000;

export interface SyncResult {
  ok: boolean;
  apiCalls: number;
  samplesAdded: number;
  sensors: number | null;
  syncedThrough: number | null;
  /** True when the run stopped at maxPagesPerRun with more to fetch. */
  incomplete: boolean;
  error?: string;
}

export class SyncJob {
  private timer: NodeJS.Timeout | null = null;
  private running: Promise<SyncResult> | null = null;
  private failures = 0;
  private lastFinished = -Infinity;
  private stopped = false;

  constructor(
    private readonly store: Store,
    private readonly api: SensorPushApi,
    private readonly config: SyncConfig = DEFAULT_SYNC,
    private readonly now: () => number = Date.now,
    private readonly log?: Pick<FastifyBaseLogger, 'info' | 'warn' | 'error'>,
  ) {}

  /** Run now, then every intervalMs (backing off after failures). */
  start(): void {
    this.stopped = false;
    this.schedule(0);
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  private schedule(delay: number): void {
    if (this.stopped) return;
    this.timer = setTimeout(() => {
      void this.runOnce().then((r) => {
        this.failures = r.ok ? 0 : this.failures + 1;
        const backoff = Math.min(this.config.intervalMs * 2 ** this.failures, MAX_BACKOFF_MS);
        // An unfinished backfill carries on right away (the client paces calls).
        this.schedule(r.ok && r.incomplete ? 0 : r.ok ? this.config.intervalMs : backoff);
      });
    }, delay);
    this.timer.unref();
  }

  /** One sync. Concurrent calls share the run in progress. */
  runOnce(): Promise<SyncResult> {
    this.running ??= this.doRun().finally(() => {
      this.running = null;
      this.lastFinished = this.now();
    });
    return this.running;
  }

  /**
   * An on-demand sync (the sync_now tool): joins a run in progress, but won't
   * start one within `cooldownMs` of the last, so a client can't make the server
   * hammer SensorPush. Returns null when it's too soon.
   */
  requestRun(cooldownMs = SYNC_NOW_COOLDOWN_MS): Promise<SyncResult> | null {
    if (this.running) return this.running;
    if (this.now() - this.lastFinished < cooldownMs) return null;
    return this.runOnce();
  }

  private async doRun(): Promise<SyncResult> {
    const { store, config } = this;
    const runId = store.startRun();
    const runStart = this.now();
    let apiCalls = 0;
    let samplesAdded = 0;
    let sensors: number | null = null;
    let windowStart: number | null = null;
    let cursor: number | null = null;

    try {
      // Sensors and gateways: names, battery, signal, alert settings.
      const metaAt = Number(store.getState('metadata_at') ?? 0);
      if (runStart - metaAt >= config.metadataEveryMs || store.allSensors().length === 0) {
        sensors = store.upsertSensors(await this.api.sensors());
        apiCalls++;
        store.upsertGateways(await this.api.gateways());
        apiCalls++;
        store.setState('metadata_at', String(runStart));
      }

      const stored = store.getState('samples_cursor');
      const deepAt = Number(store.getState('deep_resync_at') ?? 0);
      let deep = false;
      if (stored === null) {
        const found = await this.findHistoryStart(runStart);
        apiCalls += found.calls;
        windowStart = Math.min(found.oldest ?? Infinity, runStart - config.backfillDays * DAY);
        this.log?.info(
          { oldest: found.oldest === null ? null : new Date(found.oldest).toISOString() },
          'SensorPush backfill starting',
        );
        store.setState('deep_resync_at', String(runStart));
      } else {
        windowStart = Number(stored) - config.overlapMs;
        if (runStart - deepAt >= DAY) {
          windowStart = Math.min(windowStart, runStart - config.deepResyncDays * DAY);
          deep = true;
        }
      }

      let start = windowStart;
      let pages = 0;
      while (start < runStart && pages < config.maxPagesPerRun) {
        const stop = Math.min(start + config.windowDays * DAY, runStart);
        const res: ApiSamples = await this.api.samples({
          startTime: new Date(start).toISOString(),
          stopTime: new Date(stop).toISOString(),
          limit: config.limit,
          measures: [...MEASURES],
        });
        apiCalls++;
        pages++;
        const added = store.insertSamples(res.sensors ?? {});
        samplesAdded += added;
        const next = this.nextStart(start, stop, res);
        start = next;
        // Everything before `start` is now stored for every sensor. Never move
        // the cursor backwards (the overlap and deep resync re-read old data).
        cursor = Math.max(start, stored === null ? -Infinity : Number(stored));
        store.setState('samples_cursor', String(cursor));
        // Progress for a long backfill (a run otherwise logs only when it ends).
        if (added > 0) {
          this.log?.info(
            { added, through: new Date(start).toISOString() },
            'SensorPush sync window',
          );
        }
      }
      const incomplete = start < runStart;
      if (deep && !incomplete) store.setState('deep_resync_at', String(runStart));

      store.finishRun(runId, {
        ok: true,
        windowStart,
        windowStop: cursor,
        apiCalls,
        samplesAdded,
      });
      if (samplesAdded > 0 || incomplete) {
        this.log?.info({ samplesAdded, apiCalls, incomplete }, 'SensorPush sync');
      }
      return { ok: true, apiCalls, samplesAdded, sensors, syncedThrough: cursor, incomplete };
    } catch (err) {
      const error = (err as Error).message ?? String(err);
      store.finishRun(runId, {
        ok: false,
        windowStart,
        windowStop: cursor,
        apiCalls,
        samplesAdded,
        error,
      });
      this.log?.error({ err: error, apiCalls }, 'SensorPush sync failed');
      return {
        ok: false,
        apiCalls,
        samplesAdded,
        sensors,
        syncedThrough: cursor,
        incomplete: true,
        error,
      };
    }
  }

  /**
   * The oldest sample SensorPush has for any sensor. The API fills from the oldest
   * sample after startTime, so one call with limit 1 from HISTORY_FLOOR finds it.
   * A response truncated (by the API's time/size limits) before reaching a
   * sample continues from its last_time.
   */
  private async findHistoryStart(
    runStart: number,
  ): Promise<{ oldest: number | null; calls: number }> {
    let from = HISTORY_FLOOR;
    let calls = 0;
    while (calls < MAX_PROBES && from < runStart) {
      const res = await this.api.samples({
        startTime: new Date(from).toISOString(),
        stopTime: new Date(runStart).toISOString(),
        limit: 1,
        measures: ['temperature'],
      });
      calls++;
      const times = Object.values(res.sensors ?? {})
        .flat()
        .map((s) => Date.parse(s.observed))
        .filter(Number.isFinite);
      if (times.length > 0) return { oldest: Math.min(...times), calls };
      const last = res.last_time ? Date.parse(res.last_time) : NaN;
      if (!res.truncated || !(last > from)) break;
      from = last;
    }
    return { oldest: null, calls };
  }

  /** Where the next window starts, given one call's response. */
  private nextStart(start: number, stop: number, res: ApiSamples): number {
    // The documented continuation: truncated → carry on from last_time.
    if (res.truncated) {
      const last = res.last_time ? Date.parse(res.last_time) : NaN;
      if (last > start && last <= stop) return last;
      this.log?.warn({ last_time: res.last_time }, 'truncated response without a usable last_time');
      return stop;
    }
    // A sensor that hit `limit` may have more: the API fills from the oldest
    // sample, so carry on from the newest one it returned. (Windows are sized so
    // this shouldn't happen; it would take a sample every ~40 s.)
    let resume = stop;
    for (const samples of Object.values(res.sensors ?? {})) {
      if (samples.length < this.config.limit) continue;
      const newest = Math.max(
        ...samples.map((s) => Date.parse(s.observed)).filter(Number.isFinite),
      );
      if (newest > start && newest < resume) resume = newest;
    }
    if (resume !== stop) this.log?.warn('a sensor hit the per-call sample limit; continuing');
    return resume;
  }
}
