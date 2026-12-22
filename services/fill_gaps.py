from concurrent.futures import ProcessPoolExecutor, wait
import multiprocessing
import sys
from etl.mediacounts_dump import dailyinsert_from_file
import logging
import signal
from typing import List
import argparse
from datetime import date, datetime, timedelta
from etl.glams_table import close_glams_connections, get_active_glams, load_glams_images, open_glams_connections, refresh_glams_visualizations
from etl.download_mediacounts import get_nfs_file_path 

def _daily_insert(glams, filepath, date_val, pos, should_exit):
    # Since we create a new process, connections cannot be serialized
    # and therefore are required to be opened again
    open_glams_connections(glams)
    try:
        dailyinsert_from_file(glams, filepath, date_val, pos, should_exit)
    except Exception as e:
        logging.exception(e)
        raise  # let the parent see this day failed
    finally:
        close_glams_connections(glams)

def _fill_gaps_in_process(start_date, end_date, glams):
    # Single-worker mode: load the days in this process. A worker process would hold its own
    # copy of all glams' image lists (plus the manager's), ~8GB extra, which OOM-killed large days.
    failed_dates = []
    date_val = start_date
    while date_val < end_date:
        try:
            _daily_insert(glams, get_nfs_file_path(date_val), date_val, 0, None)
        except Exception as err:
            failed_dates.append(date_val)
            logging.error(f"Failed loading mediacounts for {date_val}: {err!r}")
        date_val = date_val + timedelta(days=1)
    return failed_dates

def fill_gaps(start_date, end_date, glams, num_of_workers):
    if num_of_workers == 1:
        return _fill_gaps_in_process(start_date, end_date, glams)
    date_val = start_date
    futures = []
    dates = []
    for glam in glams:
        del glam['conn']
    manager = multiprocessing.Manager()
    should_exit = manager.Event()
    # Using ProcessPoolExecutor to utulize multiple cores which are not available when using ThreadPoolExecutor.
    # max_tasks_per_child=1: each day gets a fresh worker process, since a long-lived worker
    # leaks ~0.6GB per day processed and eventually gets OOM-killed.
    with ProcessPoolExecutor(num_of_workers, max_tasks_per_child=1) as executor:
        def shutdown_handler(signum, frame):
            for future in futures:
                future.cancel()
            should_exit.set()
            sys.exit()
        signal.signal(signal.SIGINT, shutdown_handler)
        i = 0
        while date_val < end_date:
            try:
                filepath = get_nfs_file_path(date_val)
                futures.append(executor.submit(_daily_insert, glams, filepath, date_val, i % num_of_workers, should_exit))
                dates.append(date_val)
                date_val = date_val + timedelta(days=1)
                i += 1
            except Exception as err:
                logging.error(f"Error loading mediacount for date {date_val}:\n{err}")

    # Collect days whose worker raised or died (e.g. OOM-killed -> BrokenProcessPool)
    failed_dates = []
    for future_date, future in zip(dates, futures):
        if future.cancelled() or future.exception() is not None:
            failed_dates.append(future_date)
            logging.error(f"Failed loading mediacounts for {future_date}: {None if future.cancelled() else repr(future.exception())}")
    return failed_dates

def _main(start_date: date, end_date: date, glams_names: List[str], num_of_workers, refresh=True):
    glams = get_active_glams()
    if glams_names != None:
        glams = list(
            filter(lambda g:  g['name'] in glams_names, glams))
    if len(glams) == 0:
        logging.info('There are no glams to process')
        return
    logging.info(f"Filling gaps for {len(glams)} glams")
    open_glams_connections(glams)
    load_glams_images(glams)
    close_glams_connections(glams)
    failed_dates = fill_gaps(start_date, end_date, glams, num_of_workers)
    # Refresh even on partial failure, so the days that did load become visible
    if refresh:
        open_glams_connections(glams)
        refresh_glams_visualizations(glams)
        close_glams_connections(glams)
    if failed_dates:
        logging.error(f"Fill gaps finished with {len(failed_dates)} failed day(s): {', '.join(map(str, failed_dates))}")
        sys.exit(1)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(
        description="fill gaps of mediacounts for glams from a given start date")
    parser.add_argument("--start_date", type=lambda s: datetime.strptime(
        s, '%Y-%m-%d').date(), help="Start date (format Y-m-d)", required=True)
    parser.add_argument(
        "--end_date", type=lambda s: datetime.strptime(
            s, '%Y-%m-%d').date(), help="End date, default to today (format Y-m-d)", default=date.today())
    parser.add_argument("--glams", nargs='+', type=str,
                        help="Glam names to process (deafult to all)")
    parser.add_argument("--workers", type=int, help="Number of concurrent workers (default 1)", default=1)
    parser.add_argument("--no_refresh", action="store_true",
                        help="Skip refreshing the materialized views at the end (refresh later in one go)")
    args = parser.parse_args()
    _main(args.start_date, end_date=args.end_date, glams_names=args.glams, num_of_workers=args.workers,
          refresh=not args.no_refresh)
    logging.info(f"Fill gaps done")
