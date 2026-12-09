#!/usr/bin/env bash
# Sequential mediacounts backfill: Oct 20-31, then November, then December up to
# yesterday (catching up on days that pass while it runs), then re-enable the daily cron.
# Each fill_gaps.py run refreshes the materialized views at its end, so each month
# becomes visible in the app/reports as soon as its run finishes.
#
# Run with: pm2 start backfill_months.sh --name backfill-months --no-autorestart

set -uo pipefail

SERVICES_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SERVICES_DIR"
export ENV=production
export PATH="/home/yochayco/.nvm/versions/node/v15.14.0/bin:$PATH"
NFS_DIR=/mnt/nfs/dumps-clouddumps1002.wikimedia.org/other/mediacounts/daily
LOG="$SERVICES_DIR/Logs/backfill_months.log"
mkdir -p Logs

log() { echo "$(date -u '+%F %T') UTC  $*" | tee -a "$LOG"; }

# run_fill START END  -> fills [START, END) (end exclusive), 1 worker (more workers run out of RAM)
run_fill() {
  log "START fill_gaps $1 -> $2 (exclusive)"
  if ! venv/bin/python fill_gaps.py --start_date "$1" --end_date "$2" --workers 1; then
    log "FAILED fill_gaps $1 -> $2. Stopping; daily NOT re-enabled."
    exit 1
  fi
  log "DONE  fill_gaps $1 -> $2 (views refreshed)"
}

dump_exists() { [ -f "$NFS_DIR/$(date -d "$1" +%Y)/mediacounts.$1.v00.tsv.bz2" ]; }

log "===== backfill_months starting ====="
run_fill 2026-10-20 2026-11-01   # October (Oct 1-19 already loaded)
run_fill 2026-11-01 2026-12-01   # November

# December: catch up to yesterday, looping because days pass while it runs.
next=2026-12-01
while true; do
  yesterday=$(date -u -d 'yesterday' +%F)
  if [[ "$next" > "$yesterday" ]]; then
    break  # fully caught up
  fi
  # Only include days whose dump is published (it appears ~02:30-03:30 UTC the next day)
  end="$next"
  while [[ ! "$end" > "$yesterday" ]] && dump_exists "$end"; do
    end=$(date -u -d "$end + 1 day" +%F)
  done
  if [[ "$end" == "$next" ]]; then
    log "Dump for $next not published yet; waiting 30 min"
    sleep 1800
    continue
  fi
  run_fill "$next" "$end"
  next="$end"
done

log "Caught up through $(date -u -d "$next - 1 day" +%F). Re-enabling daily cron."
# Note: pm2 also runs daily.py once immediately; it reloads yesterday (idempotent, harmless).
pm2 start config/ecosystem.config.js --only daily && pm2 save
log "===== backfill_months finished ====="
