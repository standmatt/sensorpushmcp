# Security checklist

Single user. The data (temperatures and humidity in Matt's home) is low
sensitivity, but it does show presence patterns, and the server holds a
SensorPush login, so it gets the same treatment as Calorie Tracker.

## Encryption in transit

- [x] HTTPS only, Let's Encrypt cert from the shared edge Caddy. HTTP redirects
      to HTTPS; HSTS (1 year, includeSubDomains, preload) from the shared
      `hardened` snippet.
- [x] Calls to SensorPush are HTTPS with normal certificate verification.

## The Claude connector (`/mcp`)

- [x] Its key is 32 random bytes (`openssl rand -hex 32`), generated on the Mac by
      `scripts/set-keys.sh`, shown once, never in code or git.
- [x] The server stores only its SHA-256 hash and compares in constant time
      (`crypto.timingSafeEqual`).
- [x] The key travels in a request header (`Authorization: Bearer`), never in
      the URL. Pino redacts `Authorization` and `X-API-Key`; Caddy redacts
      `Authorization` by default and drops `X-Api-Key` from its error log;
      the site has no access log. (Checked in a local run: request logs carry
      method, URL, host and IP only.)
- [x] Lockout: after 10 bad keys from one IP in 15 minutes, further bad keys from
      it get 429 (with `Retry-After`) for 15 minutes. A valid key is never locked
      out, so strangers on Claude's shared servers can't lock out the real
      connector (tested). Client IPs come from Caddy's `X-Forwarded-For`, trusted
      only from private Docker-network peers.
- [x] DNS-rebinding protection: a foreign Host or Origin gets 403 (tested).
- [x] No key configured = `/mcp` is a 404 (tested), not open.
- [x] **Read-only.** No tool changes SensorPush (alerts, tags) or deletes local
      data. The worst a leaked connector key does is read sensor history and
      trigger syncs. Rotate with `./scripts/set-keys.sh mcp`.
- [x] `sync_now` has a 2-minute cooldown (tested), and every SensorPush endpoint
      is called at most once a minute regardless, so a leaked key can't get the
      SensorPush account rate-limited or blocked.

## The SensorPush login

The documented API auth needs the account's email and password every time a
token is renewed, so the server must hold them in a usable form.

- [x] **Accepted risk (Matt, 2026-12-20):** the password is stored on the VM in
      recoverable form (base64 for env-file safety; base64 is not encryption).
      It's a password used only for this SensorPush account, so a leak exposes
      nothing else. Encrypting it on the VM or moving it to Secret Manager would
      not help, since the server needs the key to decrypt it anyway.
- [x] It lives only in `/opt/sensorpush/secrets.env`: root-owned, mode 600, not
      in the backups (they copy only the SQLite file), not in git.
- [x] `set-keys.sh` reads it at a hidden prompt, checks it against SensorPush
      from the Mac, and sends it to the VM over the ssh session's stdin, never
      as a command-line argument, so it never shows in `ps` or shell history on
      either machine.
- [x] In the app it's removed from `process.env` right after startup and kept
      only inside the API client. Errors carry the HTTP status and SensorPush's
      message, never the request body (tested: the password never appears).
- [x] Access tokens live in memory only; nothing about the login is written to
      the database.
- [ ] Possible upgrade: SensorPush's OAuth endpoint (`/oauth/token`) can issue a
      refresh token (good for a year, rotated on use), so the VM would hold no
      password at all. It needs a `client_id`, obtained by emailing
      support@sensorpush.com. Not pursued for now.

## Hardening

- [x] The app publishes no ports. The edge Caddy is the only public entry; the
      VM firewall allows only 80/443 (22 only from GCP IAP). Outbound, the app
      talks only to `api.sensorpush.com`.
- [x] Input validation with Zod on every tool argument: measure and interval
      enums, string length limits, at most 50 sensor names. Measure names become
      SQL column names, so the store checks them against the fixed list again
      (tested). Everything else is a bound parameter.
- [x] Resource caps: `get_readings` returns at most 2,000 points;
      `find_excursions` scans at most 1.5 M rows; request bodies are capped at
      64 KB by Fastify and Caddy.
- [x] No CORS, no docs pages, no REST API besides `/api/health` (which reveals
      nothing). 5xx responses never leak internals (`internal_error`).
- [x] Container: non-root uid 1000, root-owned code on a read-only root FS,
      `cap_drop: ALL`, `no-new-privileges`, 192 MB memory cap.
- [x] Dependencies locked (`package-lock.json`). Only fastify and better-sqlite3
      are installed in the image (`npm ci --ignore-scripts`); the MCP SDK and Zod
      are bundled at build time. Dependabot is configured.

## Data

- [x] CSV imports (`scripts/import-csv.sh`) travel over IAP ssh, sit in the
      app's data volume (owner 1000, mode 600) only while importing, and are
      deleted afterwards, also when the import fails.

- [x] Nightly WAL-safe backup to the private GCS bucket with the same job as the
      other apps (60-day retention, write-only service account), once
      `infra/matcreator-sensorpush.patch` is applied.
- [x] No third-party analytics; nothing public but `/api/health`.

## Tests

`src/mcp.test.ts` covers the key (Bearer and X-API-Key), missing and wrong
keys, the lockout, a disabled connector, Host/Origin checks, the read-only tool
annotations and the `sync_now` cooldown. `src/sensorpush.test.ts` checks the
password never appears in errors. `deploy.sh` confirms in production that an
unauthenticated `/mcp` returns 401.
