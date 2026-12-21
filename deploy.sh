#!/usr/bin/env bash
#
# Deploy SensorPush MCP to the `mathracer` GCP VM, next to MathRacer,
# MatCreator and Calorie Tracker. Same pattern as their deploy.sh:
#
#   • checks, tests and builds LOCALLY (the 1 GB VM never runs a bundler)
#   • tars package.json + lockfile + dist/ (no .git, node_modules, DB or .env)
#   • scp's it up via IAP and runs `docker compose up -d --build` there
#   • verifies https://sensors.mattstandiford.com/api/health afterwards
#
# Run from the repo root on the Mac: ./deploy.sh
#
# Prereqs (one-time, see DEPLOY.md):
#   - DNS: A record `sensors` → 35.237.16.153
#   - The edge Caddyfile has the sensors site block (MatCreator repo, infra/edge/)
#   - Keys created: ./scripts/set-keys.sh  (writes /opt/sensorpush/secrets.env)

set -euo pipefail

ZONE=us-east1-b
PROJECT=mathracer-506914
INSTANCE=mathracer
DOMAIN=sensors.mattstandiford.com
EXPECT_IP=35.237.16.153
APP_DIR=/opt/sensorpush/app
DATA_DIR=/opt/sensorpush/data
SECRETS=/opt/sensorpush/secrets.env
REMOTE_TAR=/tmp/sensorpush-deploy.tar.gz

cd "$(dirname "$0")"

# ── 1. DNS gate ──────────────────────────────────────────────────────────────
echo "▶ Checking DNS for $DOMAIN ..."
GOT=$(dig +short "$DOMAIN" A @1.1.1.1 2>/dev/null | tail -n1 || true)
[ -n "$GOT" ] || GOT=$(dig +short "$DOMAIN" A @8.8.8.8 2>/dev/null | tail -n1 || true)
if [ "$GOT" != "$EXPECT_IP" ]; then
  cat >&2 <<MSG
✗ DNS not ready: $DOMAIN → "${GOT:-nothing}", expected $EXPECT_IP.

  Add this record at the mattstandiford.com DNS host (GoDaddy), wait for it to
  propagate, then re-run:

      Type A    Host sensors     Value $EXPECT_IP    TTL 300
MSG
  exit 1
fi
echo "  ✓ resolves to $GOT"

# ── 2. Check + build locally ──────────────────────────────────────────────────
echo "▶ Checking and building ..."
npm run format:check
npm run typecheck
npm run lint
npm test
npm run build

# ── 3. Pack ──────────────────────────────────────────────────────────────────
echo "▶ Packing ..."
TARBALL=$(mktemp -t sensorpush-deploy).tar.gz
REV="$(git rev-parse --short HEAD 2>/dev/null || echo unknown)$(git diff --quiet 2>/dev/null || echo -dirty) $(date -u +%FT%TZ)"
echo "$REV" > REVISION
COPYFILE_DISABLE=1 tar -czf "$TARBALL" \
  Dockerfile docker-compose.yml .dockerignore package.json package-lock.json REVISION dist
rm -f REVISION
echo "  $(du -h "$TARBALL" | cut -f1), revision $REV"

# ── 4. Upload ────────────────────────────────────────────────────────────────
# Port 22 only accepts GCP IAP (firewall rule `allow-ssh-iap`).
GC=(--zone="$ZONE" --project="$PROJECT" --tunnel-through-iap)
echo "▶ Uploading to $INSTANCE (via IAP) ..."
gcloud compute scp "$TARBALL" "$INSTANCE:$REMOTE_TAR" "${GC[@]}"

# ── 5. Deploy on the VM ──────────────────────────────────────────────────────
echo "▶ docker compose up -d --build on $INSTANCE ..."
gcloud compute ssh "$INSTANCE" "${GC[@]}" --command "
  set -e
  if ! sudo docker network inspect edge >/dev/null 2>&1; then
    echo '✗ Docker network edge is missing: the shared edge proxy is not running.' >&2
    echo '  MatCreator repo: infra/edge/deploy-edge.sh' >&2
    exit 1
  fi
  if ! sudo test -s '$SECRETS'; then
    echo '✗ $SECRETS is missing. Run ./scripts/set-keys.sh from the Mac first.' >&2
    exit 1
  fi
  sudo mkdir -p '$APP_DIR' '$DATA_DIR'
  sudo chown -R \$(id -un):\$(id -gn) '$APP_DIR'
  # The container runs as uid 1000 with a read-only rootfs: it can only write
  # the SQLite volume, which must be owned by 1000 and not world-readable.
  sudo chown -R 1000:1000 '$DATA_DIR'
  sudo chmod 700 '$DATA_DIR'
  find '$APP_DIR' -mindepth 1 -delete
  tar -xzf '$REMOTE_TAR' -C '$APP_DIR'
  rm -f '$REMOTE_TAR'
  cd '$APP_DIR'
  sudo docker compose up -d --build --remove-orphans
  sudo docker compose ps
  sudo docker image prune -f >/dev/null 2>&1 || true
"
rm -f "$TARBALL"

# ── 6. Verify ────────────────────────────────────────────────────────────────
echo "▶ Waiting for https://$DOMAIN/api/health (through the shared edge proxy) ..."
for _ in $(seq 1 40); do
  CODE=$(curl -s -m 8 -o /dev/null -w '%{http_code}' "https://$DOMAIN/api/health" || true)
  if [ "$CODE" = "200" ]; then
    # And confirm auth is actually enforced in production.
    NOKEY=$(curl -s -m 8 -o /dev/null -w '%{http_code}' -X POST "https://$DOMAIN/mcp" || true)
    if [ "$NOKEY" != "401" ]; then
      echo "✗ /mcp without a key returned $NOKEY, expected 401. Investigate now." >&2
      exit 1
    fi
    echo "  ✓ /api/health 200, unauthenticated /mcp 401"
    echo "✅ Deployed: https://$DOMAIN"
    exit 0
  fi
  sleep 6
done
echo "✗ https://$DOMAIN/api/health never returned 200 (last: ${CODE:-none})." >&2
echo "  Inspect: gcloud compute ssh $INSTANCE ${GC[*]} --command 'cd $APP_DIR && sudo docker compose logs --tail=80'" >&2
exit 1
