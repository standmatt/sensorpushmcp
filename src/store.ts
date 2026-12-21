/**
 * Every database operation: the sync job's writes and the MCP tools' reads.
 * Nothing else queries the database.
 */
import type { DB } from './db';
import { badRequest } from './http';
import type { ApiGateway, ApiSample, ApiSensor, Measure } from './sensorpush';
import { MEASURES } from './sensorpush';
import { isValidDate, offsetMinutes, parseDateTime, toLocalIso } from './time';

/** Units of the stored readings (what SensorPush returns). */
export const UNITS = {
  temperature: '°F',
  humidity: '%RH',
  dewpoint: '°F',
  vpd: 'kPa',
  barometric_pressure: 'inHg',
} as const satisfies Record<Measure, string>;

export const INTERVALS = {
  '1m': 60_000,
  '5m': 5 * 60_000,
  '15m': 15 * 60_000,
  '1h': 3_600_000,
  '6h': 6 * 3_600_000,
  '1d': 86_400_000,
} as const;
export type Interval = keyof typeof INTERVALS | 'raw' | 'auto';

/** Most points a readings call returns across all its sensors. */
export const MAX_POINTS = 2000;
/** `auto` aims for about this many points per sensor. */
const AUTO_TARGET_POINTS = 300;
/** Most rows find_excursions will scan in one call. */
const MAX_SCAN_ROWS = 1_500_000;
/** A sensor with no reading for this long is reported as stale. */
export const STALE_AFTER_MS = 60 * 60_000;

const round = (x: number | null | undefined, places = 2): number | null =>
  x === null || x === undefined ? null : Math.round(x * 10 ** places) / 10 ** places;

export interface SensorRow {
  id: string;
  device_id: string | null;
  name: string;
  type: string | null;
  address: string | null;
  active: number;
  battery_voltage: number | null;
  rssi: number | null;
  calibration_temp: number | null;
  calibration_humidity: number | null;
  alerts: string | null;
  updated_at: number;
}

interface SampleRow {
  sensor_id: string;
  observed: number;
  temperature: number | null;
  humidity: number | null;
  dewpoint: number | null;
  vpd: number | null;
  barometric_pressure: number | null;
  altitude: number | null;
}

export interface TimeRange {
  from: number;
  to: number;
}

const RELATIVE = /^(\d{1,5})\s*(m|min|h|d|w)$/i;
const RELATIVE_MS: Record<string, number> = {
  m: 60_000,
  min: 60_000,
  h: 3_600_000,
  d: 86_400_000,
  w: 7 * 86_400_000,
};

export class Store {
  private readonly offsetCache = new Map<number, number>();

  constructor(
    readonly db: DB,
    readonly timeZone: string,
    readonly now: () => number = Date.now,
  ) {}

  /**
   * Local wall-clock ms for an instant, so buckets (hours, days) line up with
   * local time across DST. Offsets only change on the hour, so they're cached per hour.
   */
  private localMs(t: number): number {
    const hour = Math.floor(t / 3_600_000);
    let off = this.offsetCache.get(hour);
    if (off === undefined) {
      if (this.offsetCache.size > 200_000) this.offsetCache.clear();
      off = offsetMinutes(t, this.timeZone);
      this.offsetCache.set(hour, off);
    }
    return t + off * 60_000;
  }

  // ── Sync state ────────────────────────────────────────────────────────────

  getState(key: string): string | null {
    const row = this.db.prepare('SELECT value FROM sync_state WHERE key = ?').get(key) as
      { value: string } | undefined;
    return row?.value ?? null;
  }

  setState(key: string, value: string): void {
    this.db
      .prepare(
        'INSERT INTO sync_state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
      )
      .run(key, value);
  }

  startRun(): number {
    return Number(
      this.db.prepare('INSERT INTO sync_runs (started_at) VALUES (?)').run(this.now())
        .lastInsertRowid,
    );
  }

  finishRun(
    id: number,
    r: {
      ok: boolean;
      windowStart?: number | null;
      windowStop?: number | null;
      apiCalls: number;
      samplesAdded: number;
      error?: string | null;
    },
  ): void {
    this.db
      .prepare(
        `UPDATE sync_runs SET finished_at = ?, ok = ?, window_start = ?, window_stop = ?,
           api_calls = ?, samples_added = ?, error = ? WHERE id = ?`,
      )
      .run(
        this.now(),
        r.ok ? 1 : 0,
        r.windowStart ?? null,
        r.windowStop ?? null,
        r.apiCalls,
        r.samplesAdded,
        r.error ?? null,
        id,
      );
    // Keep the run log small: the last 30 days.
    this.db.prepare('DELETE FROM sync_runs WHERE started_at < ?').run(this.now() - 30 * 86_400_000);
  }

  // ── Sync writes ───────────────────────────────────────────────────────────

  upsertSensors(sensors: Record<string, ApiSensor>): number {
    const stmt = this.db.prepare(
      `INSERT INTO sensors (id, device_id, name, type, address, active, battery_voltage, rssi,
         calibration_temp, calibration_humidity, alerts, updated_at)
       VALUES (@id, @device_id, @name, @type, @address, @active, @battery_voltage, @rssi,
         @calibration_temp, @calibration_humidity, @alerts, @updated_at)
       ON CONFLICT(id) DO UPDATE SET device_id = excluded.device_id, name = excluded.name,
         type = excluded.type, address = excluded.address, active = excluded.active,
         battery_voltage = excluded.battery_voltage, rssi = excluded.rssi,
         calibration_temp = excluded.calibration_temp,
         calibration_humidity = excluded.calibration_humidity, alerts = excluded.alerts,
         updated_at = excluded.updated_at`,
    );
    const now = this.now();
    let n = 0;
    this.db.transaction(() => {
      for (const [key, s] of Object.entries(sensors)) {
        const id = s.id || key;
        stmt.run({
          id,
          device_id: s.deviceId ?? null,
          name: s.name || id,
          type: s.type ?? null,
          address: s.address ?? null,
          active: s.active === false ? 0 : 1,
          battery_voltage: num(s.battery_voltage),
          rssi: num(s.rssi),
          calibration_temp: num(s.calibration?.temperature),
          calibration_humidity: num(s.calibration?.humidity),
          alerts: s.alerts ? JSON.stringify(s.alerts) : null,
          updated_at: now,
        });
        n++;
      }
    })();
    return n;
  }

  upsertGateways(gateways: Record<string, ApiGateway>): number {
    const stmt = this.db.prepare(
      `INSERT INTO gateways (name, last_seen, last_alert, message, paired, version, updated_at)
       VALUES (@name, @last_seen, @last_alert, @message, @paired, @version, @updated_at)
       ON CONFLICT(name) DO UPDATE SET last_seen = excluded.last_seen,
         last_alert = excluded.last_alert, message = excluded.message, paired = excluded.paired,
         version = excluded.version, updated_at = excluded.updated_at`,
    );
    const now = this.now();
    let n = 0;
    this.db.transaction(() => {
      for (const [key, g] of Object.entries(gateways)) {
        stmt.run({
          name: g.name || key,
          last_seen: time(g.last_seen),
          last_alert: time(g.last_alert),
          message: g.message ?? null,
          paired: g.paired === undefined ? null : String(g.paired),
          version: g.version ?? null,
          updated_at: now,
        });
        n++;
      }
    })();
    return n;
  }

  /** Insert samples, skipping ones already stored. Returns how many were new. */
  insertSamples(bySensor: Record<string, ApiSample[]>): number {
    const stmt = this.db.prepare(
      `INSERT OR IGNORE INTO samples (sensor_id, observed, temperature, humidity, dewpoint, vpd,
         barometric_pressure, altitude)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    let added = 0;
    this.db.transaction(() => {
      for (const [sensorId, samples] of Object.entries(bySensor)) {
        for (const s of samples) {
          const observed = time(s.observed);
          if (observed === null) continue;
          added += stmt.run(
            sensorId,
            observed,
            num(s.temperature),
            num(s.humidity),
            num(s.dewpoint),
            num(s.vpd),
            num(s.barometric_pressure),
            num(s.altitude),
          ).changes;
        }
      }
    })();
    return added;
  }

  /** The sensor's first sample from the API (not an import), or null. */
  apiOldest(sensorId: string): number | null {
    const row = this.db
      .prepare("SELECT MIN(observed) AS t FROM samples WHERE sensor_id = ? AND source = 'api'")
      .get(sensorId) as { t: number | null };
    return row.t;
  }

  /**
   * Insert imported (CSV) samples for one sensor, tagged source = 'csv'. Never
   * overwrites a stored sample. Returns how many were new.
   */
  importSamples(
    sensorId: string,
    rows: ReadonlyArray<{ observed: number; values: Partial<Record<Measure, number>> }>,
  ): number {
    const stmt = this.db.prepare(
      `INSERT OR IGNORE INTO samples (sensor_id, observed, temperature, humidity, dewpoint, vpd,
         barometric_pressure, source)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'csv')`,
    );
    let added = 0;
    this.db.transaction(() => {
      for (const { observed, values: v } of rows) {
        added += stmt.run(
          sensorId,
          observed,
          num(v.temperature),
          num(v.humidity),
          num(v.dewpoint),
          num(v.vpd),
          num(v.barometric_pressure),
        ).changes;
      }
    })();
    return added;
  }

  // ── Reads for the MCP tools ───────────────────────────────────────────────

  iso(ms: number | null): string | null {
    return ms === null ? null : toLocalIso(ms, this.timeZone);
  }

  allSensors(): SensorRow[] {
    return this.db
      .prepare('SELECT * FROM sensors ORDER BY name COLLATE NOCASE')
      .all() as SensorRow[];
  }

  /**
   * Sensors named by id or name (case-insensitive; a unique partial name works
   * too). None given = every sensor.
   */
  resolveSensors(selectors: readonly string[] | undefined): SensorRow[] {
    const all = this.allSensors();
    if (!selectors || selectors.length === 0) {
      if (all.length === 0) throw badRequest('No sensors yet: the first sync has not finished.');
      return all;
    }
    const picked = new Map<string, SensorRow>();
    for (const raw of selectors) {
      const sel = raw.trim().toLowerCase();
      const exact = all.filter((s) => s.id.toLowerCase() === sel || s.name.toLowerCase() === sel);
      const matches = exact.length ? exact : all.filter((s) => s.name.toLowerCase().includes(sel));
      if (matches.length !== 1) {
        const names = all.map((s) => s.name).join(', ');
        throw badRequest(
          matches.length === 0
            ? `No sensor matches "${raw}". Sensors: ${names}`
            : `"${raw}" matches ${matches.map((s) => s.name).join(', ')}; be more specific.`,
        );
      }
      picked.set(matches[0]!.id, matches[0]!);
    }
    return [...picked.values()];
  }

  latestSample(sensorId: string): SampleRow | null {
    return (
      (this.db
        .prepare('SELECT * FROM samples WHERE sensor_id = ? ORDER BY observed DESC LIMIT 1')
        .get(sensorId) as SampleRow | undefined) ?? null
    );
  }

  listSensors() {
    const now = this.now();
    return this.allSensors().map((s) => {
      const latest = this.latestSample(s.id);
      return {
        id: s.id,
        name: s.name,
        type: s.type,
        active: s.active === 1,
        battery_voltage: s.battery_voltage,
        signal_rssi_db: s.rssi,
        latest: latest ? this.sampleOut(latest, MEASURES) : null,
        minutes_since_reading: latest ? Math.round((now - latest.observed) / 60_000) : null,
        stale: !latest || now - latest.observed > STALE_AFTER_MS,
        alerts: s.alerts ? (JSON.parse(s.alerts) as unknown) : null,
      };
    });
  }

  listGateways() {
    const now = this.now();
    const rows = this.db
      .prepare('SELECT * FROM gateways ORDER BY name COLLATE NOCASE')
      .all() as Array<{
      name: string;
      last_seen: number | null;
      last_alert: number | null;
      message: string | null;
      paired: string | null;
      version: string | null;
    }>;
    return rows.map((g) => ({
      name: g.name,
      last_seen: this.iso(g.last_seen),
      minutes_since_seen: g.last_seen === null ? null : Math.round((now - g.last_seen) / 60_000),
      last_alert: this.iso(g.last_alert),
      message: g.message,
      paired: g.paired,
      version: g.version,
    }));
  }

  /**
   * A query range. `from`/`to` may be YYYY-MM-DD (a local day; `to` includes the
   * whole day), an ISO date-time (local if it has no offset), or a duration
   * before now such as "30m", "24h", "7d", "2w". Defaults: the last 24 hours.
   */
  range(from?: string, to?: string): TimeRange {
    const now = this.now();
    const toMs = to ? this.parseBound(to, 'to', now) : now;
    const fromMs = from ? this.parseBound(from, 'from', now) : toMs - 86_400_000;
    if (!(fromMs < toMs)) throw badRequest('from must be before to');
    return { from: fromMs, to: toMs };
  }

  private parseBound(value: string, which: 'from' | 'to', now: number): number {
    const v = value.trim();
    const rel = RELATIVE.exec(v);
    if (rel) return now - Number(rel[1]) * RELATIVE_MS[rel[2]!.toLowerCase()]!;
    if (isValidDate(v)) {
      const start = parseDateTime(`${v}T00:00:00`, this.timeZone);
      if (which === 'from') return start;
      // End of that local day = start of the next.
      return parseDateTime(`${nextDay(v)}T00:00:00`, this.timeZone);
    }
    const t = parseDateTime(v, this.timeZone);
    if (Number.isNaN(t)) {
      throw badRequest(`${which}: use YYYY-MM-DD, an ISO date-time, or a duration like 24h or 7d`);
    }
    return t;
  }

  /**
   * Readings for sensors over a range, raw or averaged into buckets that line up
   * with local time. `auto` picks the finest interval that keeps each sensor
   * around AUTO_TARGET_POINTS points.
   */
  readings(opts: {
    sensors: SensorRow[];
    range: TimeRange;
    interval: Interval;
    measures: readonly Measure[];
  }) {
    const { sensors, range } = opts;
    const measures = checkMeasures(opts.measures);
    let interval = opts.interval;
    if (interval === 'auto') {
      const span = range.to - range.from;
      const fits = (Object.keys(INTERVALS) as (keyof typeof INTERVALS)[]).find(
        (k) => span / INTERVALS[k] <= AUTO_TARGET_POINTS,
      );
      interval = fits ?? '1d';
    }

    const result = [];
    let total = 0;
    for (const s of sensors) {
      let points: Record<string, unknown>[];
      if (interval === 'raw') {
        const count = this.countSamples(s.id, range);
        if (total + count > MAX_POINTS) throw tooMany(count, total);
        const rows = this.db
          .prepare(
            'SELECT * FROM samples WHERE sensor_id = ? AND observed >= ? AND observed < ? ORDER BY observed',
          )
          .all(s.id, range.from, range.to) as SampleRow[];
        points = rows.map((r) => this.sampleOut(r, measures));
      } else {
        const size = INTERVALS[interval];
        if (!Number.isInteger(size)) throw badRequest(`Unknown interval ${String(interval)}`);
        // Aggregated here while reading in primary-key (time) order, not with SQL
        // GROUP BY: that sorts every row in the range through a temp table, and
        // the container's /tmp is a 16 MB tmpfs (it failed with "database or disk
        // is full" once years of history were imported). Memory here is one
        // accumulator per bucket.
        const k = measures.length;
        const buckets = new Map<
          number,
          { n: number; sum: number[]; cnt: number[]; min: number[]; max: number[] }
        >();
        const rows = this.db
          .prepare(
            `SELECT observed, ${measures.join(', ')} FROM samples
             WHERE sensor_id = ? AND observed >= ? AND observed < ? ORDER BY observed`,
          )
          .raw(true)
          .iterate(s.id, range.from, range.to) as IterableIterator<Array<number | null>>;
        for (const row of rows) {
          const key = Math.floor(this.localMs(row[0] as number) / size);
          let b = buckets.get(key);
          if (!b) {
            if (total + buckets.size + 1 > MAX_POINTS) throw tooMany(buckets.size + 1, total);
            b = {
              n: 0,
              sum: new Array<number>(k).fill(0),
              cnt: new Array<number>(k).fill(0),
              min: new Array<number>(k).fill(Infinity),
              max: new Array<number>(k).fill(-Infinity),
            };
            buckets.set(key, b);
          }
          b.n++;
          for (let i = 0; i < k; i++) {
            const v = row[i + 1];
            if (v === null || v === undefined) continue;
            b.sum[i]! += v;
            b.cnt[i]!++;
            if (v < b.min[i]!) b.min[i] = v;
            if (v > b.max[i]!) b.max[i] = v;
          }
        }
        // Sorted, since the repeated fall-back hour can revisit a bucket.
        points = [...buckets.entries()]
          .sort((a, b) => a[0] - b[0])
          .map(([key, b]) => {
            const out: Record<string, unknown> = {
              start: this.localBucketIso(key * size),
              samples: b.n,
            };
            measures.forEach((m, i) => {
              if (b.cnt[i] === 0) return;
              out[`${m}_avg`] = round(b.sum[i]! / b.cnt[i]!);
              out[`${m}_min`] = round(b.min[i]);
              out[`${m}_max`] = round(b.max[i]);
            });
            return out;
          });
      }
      total += points.length;
      result.push({ sensor: { id: s.id, name: s.name }, points });
    }
    return {
      from: this.iso(range.from),
      to: this.iso(range.to),
      interval,
      units: pickUnits(measures),
      sensors: result,
    };
  }

  /** min/max (with when), average and count per measure, per sensor. */
  stats(opts: { sensors: SensorRow[]; range: TimeRange; measures: readonly Measure[] }) {
    const { range } = opts;
    const measures = checkMeasures(opts.measures);
    const sensors = opts.sensors.map((s) => {
      const base = this.db
        .prepare(
          `SELECT COUNT(*) AS n, MIN(observed) AS first, MAX(observed) AS last
           FROM samples WHERE sensor_id = ? AND observed >= ? AND observed < ?`,
        )
        .get(s.id, range.from, range.to) as {
        n: number;
        first: number | null;
        last: number | null;
      };
      const out: Record<string, unknown> = {
        sensor: { id: s.id, name: s.name },
        samples: base.n,
        first_reading: this.iso(base.first),
        last_reading: this.iso(base.last),
      };
      if (base.n === 0) return out;
      for (const m of measures) {
        const agg = this.db
          .prepare(
            `SELECT AVG(${m}) AS avg, COUNT(${m}) AS n FROM samples
             WHERE sensor_id = ? AND observed >= ? AND observed < ?`,
          )
          .get(s.id, range.from, range.to) as { avg: number | null; n: number };
        if (agg.n === 0) continue;
        const extreme = (dir: 'ASC' | 'DESC') =>
          this.db
            .prepare(
              `SELECT observed, ${m} AS v FROM samples
               WHERE sensor_id = ? AND observed >= ? AND observed < ? AND ${m} IS NOT NULL
               ORDER BY ${m} ${dir}, observed LIMIT 1`,
            )
            .get(s.id, range.from, range.to) as { observed: number; v: number };
        const lo = extreme('ASC');
        const hi = extreme('DESC');
        out[m] = {
          avg: round(agg.avg),
          min: round(lo.v),
          min_at: this.iso(lo.observed),
          max: round(hi.v),
          max_at: this.iso(hi.observed),
        };
      }
      return out;
    });
    return {
      from: this.iso(range.from),
      to: this.iso(range.to),
      units: pickUnits(measures),
      sensors,
    };
  }

  /**
   * Periods when a measure was above or below a threshold. Readings in the
   * condition up to `maxGapMs` apart count as one period.
   */
  excursions(opts: {
    sensor: SensorRow;
    range: TimeRange;
    measure: Measure;
    above?: number;
    below?: number;
    maxGapMs?: number;
    limit?: number;
  }) {
    const { sensor, range, above, below } = opts;
    const [measure] = checkMeasures([opts.measure]) as [Measure];
    if ((above === undefined) === (below === undefined)) {
      throw badRequest('Give exactly one of above or below.');
    }
    const maxGap = opts.maxGapMs ?? 15 * 60_000;
    const limit = opts.limit ?? 50;
    const count = this.countSamples(sensor.id, range);
    if (count > MAX_SCAN_ROWS) {
      throw badRequest(`That range has ${count} readings; narrow it (max ${MAX_SCAN_ROWS}).`);
    }
    const inCondition = (v: number) => (above !== undefined ? v > above : v < below!);
    const isWorse = (v: number, peak: number) => (above !== undefined ? v > peak : v < peak);

    interface Run {
      start: number;
      end: number;
      peak: number;
      peakAt: number;
      samples: number;
    }
    const runs: Run[] = [];
    let cur: Run | null = null;
    const rows = this.db
      .prepare(
        `SELECT observed, ${measure} AS v FROM samples
         WHERE sensor_id = ? AND observed >= ? AND observed < ? AND ${measure} IS NOT NULL
         ORDER BY observed`,
      )
      .iterate(sensor.id, range.from, range.to) as IterableIterator<{
      observed: number;
      v: number;
    }>;
    for (const { observed, v } of rows) {
      if (!inCondition(v)) {
        if (cur) runs.push(cur);
        cur = null;
        continue;
      }
      if (cur && observed - cur.end <= maxGap) {
        cur.end = observed;
        cur.samples++;
        if (isWorse(v, cur.peak)) {
          cur.peak = v;
          cur.peakAt = observed;
        }
      } else {
        if (cur) runs.push(cur);
        cur = { start: observed, end: observed, peak: v, peakAt: observed, samples: 1 };
      }
    }
    if (cur) runs.push(cur);

    const totalMs = runs.reduce((sum, r) => sum + (r.end - r.start), 0);
    const ordered = [...runs].sort((a, b) => b.end - b.start - (a.end - a.start));
    return {
      sensor: { id: sensor.id, name: sensor.name },
      measure,
      unit: UNITS[measure],
      condition: above !== undefined ? `above ${above}` : `below ${below}`,
      from: this.iso(range.from),
      to: this.iso(range.to),
      periods_found: runs.length,
      total_minutes: Math.round(totalMs / 60_000),
      longest_periods: ordered.slice(0, limit).map((r) => ({
        start: this.iso(r.start),
        end: this.iso(r.end),
        minutes: Math.round((r.end - r.start) / 60_000),
        peak: round(r.peak),
        peak_at: this.iso(r.peakAt),
        samples: r.samples,
      })),
    };
  }

  syncStatus() {
    const last = this.db.prepare('SELECT * FROM sync_runs ORDER BY id DESC LIMIT 1').get() as
      Record<string, number | string | null> | undefined;
    const lastOk = this.db
      .prepare('SELECT finished_at FROM sync_runs WHERE ok = 1 ORDER BY id DESC LIMIT 1')
      .get() as { finished_at: number } | undefined;
    const perSensor = this.db
      .prepare(
        `SELECT s.name, s.id, COUNT(x.observed) AS samples, MIN(x.observed) AS first, MAX(x.observed) AS last,
           SUM(x.source = 'csv') AS imported
         FROM sensors s LEFT JOIN samples x ON x.sensor_id = s.id
         GROUP BY s.id ORDER BY s.name COLLATE NOCASE`,
      )
      .all() as Array<{
      name: string;
      id: string;
      samples: number;
      first: number | null;
      last: number | null;
      imported: number | null;
    }>;
    const cursor = this.getState('samples_cursor');
    return {
      now: this.iso(this.now()),
      time_zone: this.timeZone,
      last_sync: last
        ? {
            started: this.iso(Number(last.started_at)),
            finished: last.finished_at === null ? null : this.iso(Number(last.finished_at)),
            ok: last.ok === null ? null : last.ok === 1,
            samples_added: last.samples_added,
            error: last.error,
          }
        : null,
      last_successful_sync: lastOk ? this.iso(lastOk.finished_at) : null,
      synced_through: cursor ? this.iso(Number(cursor)) : null,
      sensors: perSensor.map((s) => ({
        name: s.name,
        id: s.id,
        samples: s.samples,
        imported_from_csv: s.imported ?? 0,
        first_reading: this.iso(s.first),
        last_reading: this.iso(s.last),
      })),
    };
  }

  private countSamples(sensorId: string, range: TimeRange): number {
    return (
      this.db
        .prepare(
          'SELECT COUNT(*) AS n FROM samples WHERE sensor_id = ? AND observed >= ? AND observed < ?',
        )
        .get(sensorId, range.from, range.to) as { n: number }
    ).n;
  }

  private sampleOut(r: SampleRow, measures: readonly Measure[]) {
    const out: Record<string, unknown> = { time: this.iso(r.observed) };
    for (const m of measures) if (r[m] !== null) out[m] = round(r[m]);
    return out;
  }

  /** ISO time of a bucket whose start is given in local wall-clock ms. */
  private localBucketIso(localMs: number): string {
    const wall = new Date(localMs).toISOString().slice(0, 19);
    return toLocalIso(parseDateTime(wall, this.timeZone), this.timeZone);
  }
}

function tooMany(adding: number, already: number) {
  return badRequest(
    `That would return ${adding + already} points (max ${MAX_POINTS}). Use a coarser ` +
      'interval (or "auto"), fewer sensors, or a shorter range.',
  );
}

/**
 * Measure names become SQL column names, so they must be one of the fixed list
 * (the MCP tools' Zod enums check this too; this is the second line).
 */
function checkMeasures(measures: readonly Measure[]): readonly Measure[] {
  for (const m of measures) {
    if (!MEASURES.includes(m)) throw badRequest(`Unknown measure ${String(m)}`);
  }
  return measures;
}

function pickUnits(measures: readonly Measure[]) {
  return Object.fromEntries(measures.map((m) => [m, UNITS[m]]));
}

function num(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

function time(v: unknown): number | null {
  if (typeof v !== 'string' || v === '') return null;
  const t = Date.parse(v);
  return Number.isNaN(t) ? null : t;
}

function nextDay(date: string): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
}
