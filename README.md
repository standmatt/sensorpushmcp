# SensorPush MCP

Ask Claude about your SensorPush sensors ("how cold did the garage get last
night?", "was the freezer ever above 10 °F this week?"). A small server pulls
everything from the SensorPush Cloud API into SQLite every 5 minutes and serves
it to Claude as an MCP connector.

```
SensorPush Cloud API ──(every 5 min, ≤1 call/min/endpoint)──▶ sync job ─┐
                                                                         ├─▶ SQLite
Claude ──MCP (Bearer key)──▶ sensors.mattstandiford.com/mcp ────────────┘
```

Same stack and hosting as Calorie Tracker, MathRacer and MatCreator: Fastify 5 +
better-sqlite3 in TypeScript, bundled with esbuild, one container on the shared
GCP VM behind the shared Caddy proxy. See **DEPLOY.md** and **SECURITY.md**.

## MCP tools

| Tool              | What                                                                      |
| ----------------- | ------------------------------------------------------------------------- |
| `list_sensors`    | Every sensor: latest reading, battery, signal, alert settings, stale flag |
| `get_readings`    | Readings over a range, raw or bucketed (1m–1d, or `auto`), ≤2000 points   |
| `get_stats`       | Avg / min / max (with when) per sensor over a range                       |
| `find_excursions` | Periods above/below a threshold, longest first, with total minutes        |
| `list_gateways`   | Gateways and when each was last seen                                      |
| `sync_status`     | Current time, last sync and any error, history per sensor                 |
| `sync_now`        | Pull fresh data now (2-minute cooldown)                                   |

Everything but `sync_now` only reads the local copy. Nothing writes to SensorPush.
Ranges take `YYYY-MM-DD`, an ISO date-time, or a duration before now (`24h`, `7d`).
Readings are in SensorPush's units: °F, %RH, kPa (VPD), inHg.

## Sync

- **First run:** backfills **all** history, with no cutoff. One call asks SensorPush
  for its oldest sample (the API fills from the oldest), and the backfill starts
  there in 5-day windows; if that finds nothing it falls back to
  `SP_BACKFILL_DAYS` (365). SensorPush allows about one call a minute, so each
  year takes roughly an hour; the cursor is saved after every window, so a
  restart resumes rather than starts over.
- **Every 5 minutes:** fetches from the last cursor minus 2 hours, so samples a
  gateway uploads late still land. Duplicates are ignored (`PRIMARY KEY
(sensor_id, observed)`).
- **Once a day:** re-reads the last 7 days, for longer gateway outages.
- **Sensors and gateways** (names, battery, signal) refresh every 15 minutes.
- Failures back off exponentially (up to an hour) and are visible in `sync_status`.

## Older history (CSV import)

SensorPush's cloud only has what reached it through a gateway (for Garage, from
1 Dec 2025). Earlier readings that only reached the phone app can be exported
from the app (a zip of `<Name>-starts-…-ends-….csv` files) and imported:

```bash
./scripts/import-csv.sh ~/Downloads/SensorPushData.zip --dry-run   # report only
./scripts/import-csv.sh ~/Downloads/SensorPushData.zip
```

**The API wins wherever it has data:** only rows from before a sensor's first API
sample are imported, tagged `source = 'csv'`; nothing stored is ever overwritten,
so re-running adds nothing. Timestamps in the export are local time (verified
against the API); the repeated hour when clocks fall back is placed correctly.

## Layout

| Path                                | What                                                              |
| ----------------------------------- | ----------------------------------------------------------------- |
| `src/sensorpush.ts`                 | SensorPush API client: auth, token cache, per-endpoint pacing     |
| `src/sync.ts`                       | The sync job (backfill, overlap, daily resync, resume)            |
| `src/csv.ts`, `src/import.ts`       | CSV export parsing and import; `src/import-cli.ts` runs it        |
| `src/store.ts`                      | Every database read and write (sync and MCP share it)             |
| `src/mcp.ts`                        | The MCP tools                                                     |
| `src/routes.ts`                     | `/mcp`: key check, lockout, Host/Origin checks                    |
| `src/db.ts`                         | Schema + migrations (`PRAGMA user_version`)                       |
| `src/app.ts`, `src/config.ts`       | Fastify setup, health check; env config                           |
| `src/auth.ts`, `src/limiter.ts`     | Key hashing / constant-time match; bad-key lockout (MatCreator's) |
| `src/time.ts`, `src/logging.ts`     | Time zones on Intl; pino options that redact auth headers         |
| `src/*.test.ts`, `src/testing.ts`   | Vitest, with a fake SensorPush                                    |
| `deploy.sh`, `scripts/set-keys.sh`  | Deploy; set the connector key and SensorPush login (from the Mac) |
| `scripts/import-csv.sh`             | Import an app CSV export into production (from the Mac)           |
| `infra/matcreator-sensorpush.patch` | Shared proxy + backup changes, applied in the MatCreator repo     |

## Commands

| Command                                                 | What it does                     |
| ------------------------------------------------------- | -------------------------------- |
| `npm install`                                           | Install                          |
| `npm run dev`                                           | Server with reload (tsx)         |
| `npm test`                                              | Vitest                           |
| `npm run typecheck` / `npm run lint` / `npm run format` | Types, ESLint, Prettier          |
| `npm run build`                                         | `dist/index.js` (esbuild bundle) |

Gates before calling something done (CI and `deploy.sh` run them too):
`npm run format:check && npm run typecheck && npm run lint && npm test && npm run build`.

For local dev, copy `.env.example` to `.env`, set `SP_MCP_KEY_HASH` to
`printf %s devkey | shasum -a 256`, and optionally your SensorPush login.
