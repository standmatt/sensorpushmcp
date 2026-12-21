#!/usr/bin/env bash
#
# Create or rotate SensorPush MCP credentials.
#
#   ./scripts/set-keys.sh              both (first-time setup)
#   ./scripts/set-keys.sh mcp          rotate just the Claude connector key
#   ./scripts/set-keys.sh sensorpush   change the SensorPush login
#
# The connector key is 32 random bytes generated HERE on the Mac. Only its
# SHA-256 hash goes to the VM; the raw value is printed once.
#
# The SensorPush login has to be usable by the server, so it can't be hashed.
# It's typed at a hidden prompt, checked against SensorPush from the Mac, and
# sent to the VM over the ssh session's stdin (never on a command line, so it
# can't show up in `ps` or shell history). It's stored base64-encoded (for safe
# env-file parsing, not secrecy) in /opt/sensorpush/secrets.env: root-owned,
# mode 600.

set -euo pipefail

ZONE=us-east1-b
PROJECT=mathracer-506914
INSTANCE=mathracer
DOMAIN=sensors.mattstandiford.com
SECRETS=/opt/sensorpush/secrets.env
APP_DIR=/opt/sensorpush/app

cd "$(dirname "$0")/.."

WHICH=${1:-all}
case "$WHICH" in
  all) DO_MCP=1 DO_SP=1 ;;
  mcp) DO_MCP=1 DO_SP=0 ;;
  sensorpush) DO_MCP=0 DO_SP=1 ;;
  *) sed -n '3,7p' "$0" | sed 's/^# \{0,1\}//' >&2; exit 2 ;;
esac

LINES=""
if [ "$DO_SP" = 1 ]; then
  read -rp "SensorPush email: " SP_EMAIL
  read -rsp "SensorPush password: " SP_PASSWORD
  echo
  [ -n "$SP_EMAIL" ] && [ -n "$SP_PASSWORD" ] || { echo "✗ email and password are required" >&2; exit 1; }
  case "$SP_EMAIL" in *[[:space:]]*) echo "✗ email has whitespace" >&2; exit 1 ;; esac
  echo "▶ Checking the login with SensorPush ..."
  printf '%s\n%s' "$SP_EMAIL" "$SP_PASSWORD" | node scripts/check-login.mjs
  LINES+="SENSORPUSH_EMAIL=$SP_EMAIL"$'\n'
  LINES+="SENSORPUSH_PASSWORD_B64=$(printf %s "$SP_PASSWORD" | base64 | tr -d '\n')"$'\n'
  unset SP_PASSWORD
fi
if [ "$DO_MCP" = 1 ]; then
  MCP_KEY=$(openssl rand -hex 32)
  LINES+="SP_MCP_KEY_HASH=$(printf %s "$MCP_KEY" | shasum -a 256 | cut -d' ' -f1)"$'\n'
fi

GC=(--zone="$ZONE" --project="$PROJECT" --tunnel-through-iap)
echo "▶ Writing to $INSTANCE:$SECRETS ..."
# The remote script only ever sees the values on stdin. Each line is KEY=VALUE;
# any existing line for that KEY is replaced. Values are hex, base64 or an
# email, so they're safe in an env file unquoted.
# shellcheck disable=SC2016 # expanded on the VM, not here
printf '%s' "$LINES" | gcloud compute ssh "$INSTANCE" "${GC[@]}" --command '
  set -e
  S='"$SECRETS"'
  sudo mkdir -p /opt/sensorpush
  sudo touch "$S"
  sudo chown root:root "$S"
  sudo chmod 600 "$S"
  while IFS= read -r kv; do
    [ -n "$kv" ] || continue
    k=${kv%%=*}
    case "$k" in SP_MCP_KEY_HASH|SENSORPUSH_EMAIL|SENSORPUSH_PASSWORD_B64) ;; *) echo "bad key $k" >&2; exit 1 ;; esac
    sudo sed -i "/^$k=/d" "$S"
    printf "%s\n" "$kv" | sudo tee -a "$S" >/dev/null
  done
  sudo sed -i "/^SENSORPUSH_PASSWORD=/d" "$S"
  # Restart the app (if deployed) so the new values take effect.
  if [ -f '"$APP_DIR"'/docker-compose.yml ]; then
    cd '"$APP_DIR"' && sudo docker compose up -d --no-build --force-recreate app
  fi
'
unset LINES

echo
if [ "$DO_SP" = 1 ]; then
  echo "SensorPush login stored on the VM."
fi
if [ "$DO_MCP" = 1 ]; then
  echo "Save this now; it is not stored anywhere else."
  echo "  Claude connector:"
  echo "    URL:            https://$DOMAIN/mcp"
  echo "    Authentication: No sign-in"
  echo "    Request header: Authorization = Bearer $MCP_KEY"
fi
