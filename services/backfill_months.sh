#!/usr/bin/env bash
# Sequential mediacounts backfill, interleaved with the normal daily run:
#   - Backfills one day at a time (fill_gaps.py --no_refresh), so between days it can
#     take its "daily turn": once per UTC day, after 04:00 and once yesterday's dump is
#     published, it runs daily.py (etl.js + yesterday's mediacounts + views refresh).
#   - Refreshes the views at the end of each month, so the month becomes visible.
#   - Only one heavy process runs at a time (the VM can't hold two in RAM).
#   - Since daily.py is run from here every day from Dec 9 on, it covers Dec 8 onward,
#     so the backfill itself only needs to reach Dec 7.
#   - When done, hands the daily job back to the pm2 cron (0 4 * * *).
#
# Run with: pm2 start backfill_months.sh --name backfill-months --interpreter bash --no-autorestart

set -uo pipefail

SERVICES_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SERVICES_DIR"
export ENV=production
export PATH="/home/yochayco/.nvm/versions/node/v15.14.0/bin:$PATH"
NFS_DIR=/mnt/nfs/dumps-clouddumps1002.wikimedia.org/other/mediacounts/daily
LOG="$SERVICES_DIR/Logs/backfill_months.log"
STATE_DIR="$SERVICES_DIR/Logs/backfill_state"   # holds daily_done_<UTC date> markers
DAILY_HOUR=4                                     # same as the pm2 cron
mkdir -p Logs "$STATE_DIR"

log() { echo "$(date -u '+%F %T') UTC  $*" | tee -a "$LOG"; }
next_day() { date -u -d "$1 + 1 day" +%F; }
dump_exists() { [ -f "$NFS_DIR/$(date -d "$1" +%Y)/mediacounts.$1.v00.tsv.bz2" ]; }

# Runs daily.py if today's daily is due and hasn't run yet.
maybe_run_daily() {
  local today hour yesterday
  today=$(date -u +%F)
  hour=$(date -u +%H)
  [ -f "$STATE_DIR/daily_done_$today" ] && return 0
  (( 10#$hour >= DAILY_HOUR )) || return 0
  yesterday=$(date -u -d yesterday +%F)
  if ! dump_exists "$yesterday"; then
    log "daily due, but dump for $yesterday not published yet; retrying after the next backfill day"
    return 0
  fi
  log "START daily.py (loads $yesterday)"
  venv/bin/python daily.py
  log "DONE  daily.py (exit $?; details in Logs/cronjob_$today.log)"
  touch "$STATE_DIR/daily_done_$today"
}

# fill_month START END -> backfills [START, END) day by day, then refreshes the views
fill_month() {
  local d="$1" end="$2"
  log "START month $1 -> $2 (exclusive)"
  while [[ "$d" < "$end" ]]; do
    maybe_run_daily
    log "  backfill $d"
    if ! venv/bin/python fill_gaps.py --start_date "$d" --end_date "$(next_day "$d")" --workers 1 --no_refresh; then
      log "FAILED backfill of $d. Stopping; daily cron NOT re-enabled."
      exit 1
    fi
    d=$(next_day "$d")
  done
  maybe_run_daily
  log "  refreshing views for month $1 -> $2"
  # start == end: loads no days, only refreshes the materialized views
  if ! venv/bin/python fill_gaps.py --start_date "$end" --end_date "$end" --workers 1; then
    log "FAILED views refresh after month $1 -> $2. Stopping; daily cron NOT re-enabled."
    exit 1
  fi
  log "DONE  month $1 -> $2 (views refreshed)"
}

log "===== backfill_months starting (interleaved with daily) ====="
fill_month 2026-10-26 2026-11-01   # October (Oct 1-19 loaded originally, Oct 20-25 by earlier runs)
fill_month 2026-11-01 2026-12-01   # November
fill_month 2026-12-01 2026-12-08   # December 1-7 (daily.py, run from here, covers Dec 8 onward)
maybe_run_daily

# Hand over to the pm2 cron. pm2 runs daily.py immediately on start, so start it at a
# moment when that immediate run *is* the due daily run, to avoid a duplicate run.
today=$(date -u +%F)
if [ -f "$STATE_DIR/daily_done_$today" ] || (( 10#$(date -u +%H) < DAILY_HOUR )); then
  start_at=$(date -u -d "$( [ -f "$STATE_DIR/daily_done_$today" ] && echo tomorrow || echo today ) 0$DAILY_HOUR:05" +%s)
  log "Waiting until $(date -u -d "@$start_at" '+%F %T') UTC to hand daily over to pm2"
  sleep $(( start_at - $(date -u +%s) ))
fi
log "Re-enabling pm2 daily cron (its immediate run is the due daily run)."
pm2 start config/ecosystem.config.js --only daily && pm2 save
log "===== backfill_months finished ====="
