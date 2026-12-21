import Database from 'better-sqlite3';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

export type DB = Database.Database;

/**
 * DATABASE_PATH, or `data/sensorpush.sqlite` in the repo (resolved from this
 * file, so it works from `src/` under tsx and from the bundled `dist/`).
 * In production it's /data/sensorpush.sqlite: the shared backup job expects
 * /data/<app>.sqlite inside the container.
 */
export function resolveDbPath(env: NodeJS.ProcessEnv = process.env): string {
  return env.DATABASE_PATH || fileURLToPath(new URL('../data/sensorpush.sqlite', import.meta.url));
}

/**
 * Schema migrations, applied in order; `PRAGMA user_version` records how many
 * have run. Never edit a released migration: append a new one.
 *
 * Times are integer milliseconds since the epoch. Readings are stored in the
 * units SensorPush returns: °F, %RH, kPa (VPD), inHg, ft.
 */
export const MIGRATIONS: readonly string[] = [
  // 1: initial schema
  `
  CREATE TABLE sensors (
    id                   TEXT PRIMARY KEY, -- SensorPush's long id, e.g. "12345.678901234"
    device_id            TEXT,
    name                 TEXT NOT NULL,
    type                 TEXT,
    address              TEXT,
    active               INTEGER NOT NULL DEFAULT 1,
    battery_voltage      REAL,
    rssi                 REAL,
    calibration_temp     REAL,
    calibration_humidity REAL,
    alerts               TEXT, -- JSON as SensorPush returns it
    updated_at           INTEGER NOT NULL
  );

  CREATE TABLE gateways (
    name       TEXT PRIMARY KEY,
    last_seen  INTEGER,
    last_alert INTEGER,
    message    TEXT,
    paired     TEXT,
    version    TEXT,
    updated_at INTEGER NOT NULL
  );

  -- One row per sensor per observation. Re-fetched samples are ignored, so
  -- overlapping sync windows are harmless.
  CREATE TABLE samples (
    sensor_id           TEXT    NOT NULL,
    observed            INTEGER NOT NULL,
    temperature         REAL,
    humidity            REAL,
    dewpoint            REAL,
    vpd                 REAL,
    barometric_pressure REAL,
    altitude            REAL,
    PRIMARY KEY (sensor_id, observed)
  ) WITHOUT ROWID;

  CREATE TABLE sync_runs (
    id            INTEGER PRIMARY KEY,
    started_at    INTEGER NOT NULL,
    finished_at   INTEGER,
    ok            INTEGER,
    window_start  INTEGER,
    window_stop   INTEGER,
    api_calls     INTEGER NOT NULL DEFAULT 0,
    samples_added INTEGER NOT NULL DEFAULT 0,
    error         TEXT
  );

  -- Small key/value state: the sample cursor and the last deep resync.
  CREATE TABLE sync_state (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
  `,
  // 2: the first deploy (2026-12-21) synced with `active: false`, which SensorPush
  // treats as "only inactive sensors", so it walked part of the backfill and
  // stored nothing. Forget the cursor so the backfill starts over.
  `
  DELETE FROM sync_state WHERE key IN ('samples_cursor', 'deep_resync_at', 'metadata_at');
  `,
  // 3: the backfill now starts at the oldest sample SensorPush has instead of a
  // year back. Forget the cursor once so it restarts there; samples already
  // stored are skipped.
  `
  DELETE FROM sync_state WHERE key IN ('samples_cursor', 'deep_resync_at');
  `,
  // 4: where each sample came from: 'api' (the sync) or 'csv' (an app export,
  // imported only for the period before the API's first sample).
  `
  ALTER TABLE samples ADD COLUMN source TEXT NOT NULL DEFAULT 'api'
    CHECK (source IN ('api', 'csv'));
  `,
];

export function openDb(path: string = resolveDbPath()): DB {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path);
  if (path !== ':memory:') db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.pragma('busy_timeout = 5000');
  migrate(db);
  return db;
}

function migrate(db: DB): void {
  const current = db.pragma('user_version', { simple: true }) as number;
  for (let i = current; i < MIGRATIONS.length; i++) {
    db.transaction(() => {
      db.exec(MIGRATIONS[i]!);
      db.pragma(`user_version = ${i + 1}`);
    })();
  }
}
