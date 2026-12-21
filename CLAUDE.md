# SensorPush MCP: notes for agents

SensorPush Cloud API → SQLite → MCP connector for Claude. Fastify 5 +
better-sqlite3 + Zod, TypeScript, esbuild bundle, Vitest. Same conventions as
Matt's Calorie Tracker and MatCreator repos; when in doubt, do what they do.

**Gates before you report done:** `npm run format:check && npm run typecheck &&
npm run lint && npm test && npm run build`. `shellcheck deploy.sh scripts/*.sh`
if you touched a script.

## Rules

- **Database access lives in `src/store.ts`**, shared by the sync job and the MCP
  tools. Don't query the database from tools or routes.
- **The connector stays read-only.** No tool may write to SensorPush (alerts,
  tags) or delete local data without Matt deciding so first (record it in
  SECURITY.md). Read tools keep `readOnlyHint: true`.
- **Respect SensorPush's rate limit**: at most one call a minute per endpoint
  (`minGapMs` in `src/sensorpush.ts`), and `sync_now` keeps its cooldown.
- **Samples are idempotent** (`PRIMARY KEY (sensor_id, observed)`, `INSERT OR
IGNORE`); the sync relies on re-reading overlapping windows. The cursor never
  moves backwards.
- **The API is the source of truth where it has data.** CSV imports only add
  samples from before a sensor's first `source = 'api'` sample (Matt's call,
  2026-12-21), tagged `source = 'csv'`, and never overwrite.
- **Measure names are SQL column names**: they must come from `MEASURES` and pass
  `checkMeasures`. Everything else is a bound parameter.
- **Times are epoch ms in the database** and ISO-8601 with the local offset in
  tool output (`src/time.ts`). Never return a naive local time.
- **Secrets:** only the SHA-256 hash of the connector key reaches the server. The
  SensorPush password is in `/opt/sensorpush/secrets.env` (root 600) and must
  never be logged, put in an error message, written to the database, or passed
  on a command line. Keys travel in headers only. Never add an analytics or error
  reporter that records headers or the environment.
- **Tests come with the code**, using `FakeApi` in `src/testing.ts`.
- **Runtime dependencies** are only what the bundle can't inline (fastify,
  better-sqlite3). The image installs with `npm ci --ignore-scripts`.
- **Ops:** `DEPLOY.md`. Deploys run from Matt's Mac. The shared proxy and backup
  job live in the MatCreator repo; changes there go in as a patch
  (`infra/matcreator-sensorpush.patch`) for Matt to apply.
- No secrets in the repo. Production config: `docker-compose.yml` + the VM's
  `/opt/sensorpush/secrets.env`.
