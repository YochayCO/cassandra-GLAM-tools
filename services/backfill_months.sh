#!/usr/bin/env bash
# Sequential mediacounts backfill, interleaved with the normal daily run:
#   - Backfills one day at a time (fill_gaps.py --no_refresh), so between days it can
#     take its "daily turn": once per UTC day, after 04:00 and once yesterday's dump is
#     published, it runs daily.py (etl.js + yesterday's mediacounts + views refresh).
#   - Refreshes the views at the end of each month, so the month becomes visible.
#   - Only one heavy process runs at a time (the VM can't hold two in RAM).
#   - Retries a failed step (e.g. the DB restarting / in recovery mode) before giving up.
#   - When done, hands the daily job back to the pm2 cron (0 4 * * *).
#
# History: Oct 1-19 loaded originally; Oct 20-31 and Nov 1-7 by earlier runs of this script;
# daily.py (run from here) loaded Dec 8-11. Stopped Dec 12 15:41 when the DB crashed.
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
MAX_ATTEMPTS=8                                   # per step
RETRY_WAIT=900                                   # seconds between attempts (15 min)
mkdir -p Logs "$STATE_DIR"

log() { echo "$(date -u '+%F %T') UTC  $*" | tee -a "$LOG"; }
next_day() { date -u -d "$1 + 1 day" +%F; }
dump_exists() { [ -f "$NFS_DIR/$(date -d "$1" +%Y)/mediacounts.$1.v00.tsv.bz2" ]; }

# run_with_retry DESCRIPTION CMD... -> retries CMD; exits the whole script if it keeps failing
run_with_retry() {
  local desc="$1"; shift
  local attempt
  local rc
  for (( attempt = 1; attempt <= MAX_ATTEMPTS; attempt++ )); do
    "$@"
    rc=$?
    (( rc == 0 )) && return 0
    if (( rc == 137 )); then   # SIGKILL, i.e. OOM-killed: retrying would only fail the same way
      log "FAILED $desc: killed (exit 137, likely out of memory). Not retrying; stopping, daily cron NOT re-enabled."
      exit 1
    fi
    log "  attempt $attempt/$MAX_ATTEMPTS of $desc failed (exit $rc)"
    if (( attempt < MAX_ATTEMPTS )); then
      sleep "$RETRY_WAIT"
      maybe_run_daily   # don't skip the daily run while waiting out a failure
    fi
  done
  log "FAILED $desc after $MAX_ATTEMPTS attempts. Stopping; daily cron NOT re-enabled."
  exit 1
}

# Runs daily.py if today's daily is due and hasn't run yet.
# daily.py exits 0 even when it fails internally, so its log is checked too;
# on failure the day is not marked done and it is retried at the next opportunity.
maybe_run_daily() {
  local today hour yesterday daily_log lines_before rc
  today=$(date -u +%F)
  hour=$(date -u +%H)
  [ -f "$STATE_DIR/daily_done_$today" ] && return 0
  (( 10#$hour >= DAILY_HOUR )) || return 0
  yesterday=$(date -u -d yesterday +%F)
  if ! dump_exists "$yesterday"; then
    log "daily due, but dump for $yesterday not published yet; retrying after the next backfill day"
    return 0
  fi
  daily_log="Logs/cronjob_$today.log"
  lines_before=$( [ -f "$daily_log" ] && wc -l < "$daily_log" || echo 0 )
  log "START daily.py (loads $yesterday)"
  venv/bin/python daily.py
  rc=$?
  if (( rc != 0 )) || tail -n +"$((lines_before + 1))" "$daily_log" 2>/dev/null | grep -q 'Error running daily.js'; then
    log "FAILED daily.py (exit $rc; see $daily_log). Will retry after the next backfill day."
    return 0
  fi
  log "DONE  daily.py (details in $daily_log)"
  touch "$STATE_DIR/daily_done_$today"
}

# fill_days START END -> backfills [START, END) one day at a time, no views refresh
fill_days() {
  local d="$1" end="$2"
  while [[ "$d" < "$end" ]]; do
    maybe_run_daily
    log "  backfill $d"
    run_with_retry "backfill of $d" \
      venv/bin/python fill_gaps.py --start_date "$d" --end_date "$(next_day "$d")" --workers 1 --no_refresh
    d=$(next_day "$d")
  done
}

# refresh_views LABEL -> refreshes the materialized views (fill_gaps with start == end loads no days)
refresh_views() {
  maybe_run_daily
  log "  refreshing views ($1)"
  run_with_retry "views refresh ($1)" \
    venv/bin/python fill_gaps.py --start_date 2026-01-01 --end_date 2026-01-01 --workers 1
  log "DONE  $1 (views refreshed)"
}

log "===== backfill_months starting (resume after Dec 5 OOM) ====="
# October/November done; Dec 1-4 backfilled; daily.py loaded Dec 8-11 and Dec 14-19.
# Dec 5 was OOM-killed repeatedly (fixed: fill_gaps.py now runs in-process with 1 worker);
# daily.py was skipped Dec 21-22 while retrying, so Dec 20 is backfilled too.
log "START December (Dec 5-7, Dec 12-13, Dec 20; daily.py covers Dec 21 onward)"
fill_days 2026-12-05 2026-12-08
fill_days 2026-12-12 2026-12-14
fill_days 2026-12-20 2026-12-21
refresh_views "December"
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
