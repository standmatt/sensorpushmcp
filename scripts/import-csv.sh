#!/usr/bin/env bash
#
# Import a SensorPush app CSV export into production.
#
#   ./scripts/import-csv.sh <export.zip | export.csv | export.csv.gz> [--dry-run] [--sensor NAME] [--before ISO]
#
# Only rows from before each sensor's first API sample are imported; the API is
# the source for everything after (see src/import.ts). Re-running is harmless:
# stored samples are never overwritten or duplicated.
#
# The file is gzipped here, uploaded via IAP, and imported by a one-off container
# from the app's image (`docker compose run --rm`): same volume and settings, but
# its own memory limit, so it can't squeeze the running server. The upload is
# deleted afterwards. The sensor defaults to the file name's "<Name>-starts-"
# prefix, as the SensorPush app names its exports.

set -euo pipefail

ZONE=us-east1-b
PROJECT=mathracer-506914
INSTANCE=mathracer
APP_DIR=/opt/sensorpush/app
IMPORT_DIR=/opt/sensorpush/data/import

[ $# -ge 1 ] || { sed -n '3,6p' "$0" | sed 's/^# \{0,1\}//' >&2; exit 2; }
SRC=$1
shift
[ -f "$SRC" ] || { echo "✗ no such file: $SRC" >&2; exit 1; }

WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT

case "$SRC" in
  *.zip)
    unzip -q "$SRC" -d "$WORK/unzipped"
    CSVS=()
    while IFS= read -r f; do CSVS+=("$f"); done < <(find "$WORK/unzipped" -type f -name '*.csv' ! -path '*/__MACOSX/*')
    [ ${#CSVS[@]} -gt 0 ] || { echo "✗ no .csv in $SRC" >&2; exit 1; }
    ;;
  *.csv | *.csv.gz) CSVS=("$SRC") ;;
  *) echo "✗ expected a .zip, .csv or .csv.gz" >&2; exit 1 ;;
esac

GC=(--zone="$ZONE" --project="$PROJECT" --tunnel-through-iap)
# Remote arguments, each quoted for the remote shell.
EXTRA=""
for a in "$@"; do EXTRA+=" $(printf '%q' "$a")"; done

for csv in "${CSVS[@]}"; do
  name=$(basename "$csv")
  case "$name" in *.gz) gz="$WORK/$name" ; cp "$csv" "$gz" ;; *) gz="$WORK/$name.gz" ; gzip -c "$csv" > "$gz" ;; esac
  gzname=$(basename "$gz")
  echo "▶ $name ($(du -h "$gz" | cut -f1) gzipped): uploading ..."
  gcloud compute scp "$gz" "$INSTANCE:/tmp/$gzname" "${GC[@]}"
  echo "▶ importing on $INSTANCE ..."
  gcloud compute ssh "$INSTANCE" "${GC[@]}" --command "
    set -e
    sudo mkdir -p '$IMPORT_DIR'
    sudo install -o 1000 -g 1000 -m 600 '/tmp/$gzname' '$IMPORT_DIR/$gzname'
    rm -f '/tmp/$gzname'
    cd '$APP_DIR'
    status=0
    sudo docker compose run --rm --no-deps -T app node dist/import-cli.js '/data/import/$gzname'$EXTRA || status=\$?
    sudo rm -f '$IMPORT_DIR/$gzname'
    exit \$status
  "
done
echo "✅ done"
