# SensorPush MCP: Hosting & Deploy

Runs on the existing **`mathracer` GCP VM** (e2-micro, us-east1-b, project
`mathracer-506914`, static IP `35.237.16.153`) next to MathRacer, MatCreator and
Calorie Tracker, using the same layout. No new VM, nothing extra to pay.

```
Claude                                   SensorPush Cloud API
  │ HTTPS                                        ▲ HTTPS (outbound only)
  ▼                                              │
edge Caddy (/opt/edge, MatCreator repo infra/edge/) ── Let's Encrypt
  │ reverse_proxy sensorpush:3000 (Docker network `edge`)
  ▼                                              │
app container (Fastify: /mcp + sync loop), compose project `sensorpush`
  │
SQLite: /opt/sensorpush/data/sensorpush.sqlite ⟶ /data in the container
Secrets: /opt/sensorpush/secrets.env (root 600)
```

| Thing           | Calorie Tracker               | SensorPush MCP               |
| --------------- | ----------------------------- | ---------------------------- |
| Hostname        | `calories.mattstandiford.com` | `sensors.mattstandiford.com` |
| Edge alias      | `calorietracker:3000`         | `sensorpush:3000`            |
| Compose project | `calorietracker`              | `sensorpush`                 |
| VM dirs         | `/opt/calorietracker/`        | `/opt/sensorpush/`           |
| Memory cap      | 192 MB                        | 192 MB                       |

**Memory:** this is the fourth app on a 1 GB VM. Check headroom after the first
deploy (`free -m; sudo docker stats --no-stream`, below).

**Disk:** a sensor logging once a minute adds ~525k rows a year, roughly 25–35
MB in SQLite. Ten sensors is a few hundred MB a year.

## First deploy (one-time, in order)

All from the Mac, with `gcloud` signed in. Each step is a production change.

1. **SensorPush API access.** Sign in once at https://dashboard.sensorpush.com/
   and accept the API terms. ✅ done

2. **DNS.** `A  sensors  35.237.16.153`. ✅ done (resolves on 1.1.1.1 and 8.8.8.8)

3. **Shared proxy (MatCreator repo).**

   ```bash
   cd ~/MatCreator
   git apply ~/sensorpushmcp/infra/matcreator-sensorpush.patch
   ./infra/edge/deploy-edge.sh          # validates on the VM, then restarts Caddy (1–2 s blip for every site)
   ```

   The patch adds the `sensors` site block (hardened headers, a JSON-only CSP, a
   64 KB body cap, no access log) and adds `sensorpush` to the backup, restore and
   pull-to-Mac app lists. Commit it in MatCreator afterwards.

4. **Keys.**

   ```bash
   cd ~/sensorpushmcp
   ./scripts/set-keys.sh
   ```

   It asks for the SensorPush email and password (hidden), checks them against
   SensorPush and lists your sensors, then stores them on the VM and prints the
   Claude connector key **once**. Save the key in your password manager.

5. **Deploy.**

   ```bash
   ./deploy.sh
   ```

   Runs the gates locally, checks DNS, the `edge` network and the secrets file,
   ships `dist/` + the lockfile, runs `docker compose up -d --build`, then
   confirms through the real proxy that `/api/health` is 200 and an
   unauthenticated `/mcp` is 401.

6. **Backups (MatCreator repo).** Only after the first deploy: the backup job
   fails for an app whose `/opt/<app>/app` doesn't exist yet (the other apps
   are still backed up).

   ```bash
   cd ~/MatCreator && ./scripts/backup/install.sh   # updates the job and runs one backup
   ```

7. **Claude connector.** In Claude: Settings → Connectors → Add custom connector:
   - URL: `https://sensors.mattstandiford.com/mcp`
   - Authentication: **No sign-in**
   - Request headers → Add header: name `Authorization`, value
     `Bearer <connector key>` (from step 4)

8. **Watch the backfill.** Ask Claude for `sync_status`, or check the logs. A
   pulls your whole SensorPush history, oldest first, at about an hour per year
   of it (the logs show `SensorPush backfill starting` with the oldest sample
   found, then one line per window). Today's readings appear at the end.

## Later deploys

```bash
./deploy.sh
```

## Operations

```bash
GC="--zone=us-east1-b --project=mathracer-506914 --tunnel-through-iap"
gcloud compute ssh mathracer $GC --command 'cd /opt/sensorpush/app && sudo docker compose logs --tail=80'
gcloud compute ssh mathracer $GC --command 'free -m; sudo docker stats --no-stream'
```

Backups: the nightly job (MatCreator repo, `scripts/backup/`) writes
`gs://mathracer-506914-sqlite-backups/sensorpush/…`. The database holds only
sensor data (no secrets; the SensorPush token stays in memory). Restore with
that repo's `scripts/backup/restore.sh sensorpush …`.

Import older history from the SensorPush app (see README, "Older history"):
`./scripts/import-csv.sh ~/Downloads/SensorPushData.zip --dry-run`, then without
`--dry-run`. It runs in a one-off container with its own memory limit and
deletes the upload afterwards.

Change the SensorPush password: change it at SensorPush, then
`./scripts/set-keys.sh sensorpush`. Rotate the connector key:
`./scripts/set-keys.sh mcp`, then update the header in Claude's connector settings.
