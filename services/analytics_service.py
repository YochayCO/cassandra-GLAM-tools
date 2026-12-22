"""Self-hosted usage analytics: stores the events that the web app forwards.

    python3 analytics_service.py serve [--port 8082]
    python3 analytics_service.py export analytics.sql

"export" writes a Postgres-style dump to open in tools/analytics-viewer.html.

Shares a server with heavy import jobs, so it is kept deliberately small: only
the standard library, one request at a time, one SQLite file, and hard limits on
its own memory and on the size of the file.
"""
import argparse
import hashlib
import hmac
import json
import os
import secrets
import sqlite3
import sys
import time
import uuid
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, HTTPServer

DEFAULT_DB = os.path.join(os.path.dirname(os.path.abspath(__file__)), "analytics-data", "analytics.db")
MEMORY_LIMIT = 256 * 1024 * 1024  # address space; real use is about a tenth
MAX_DB_SIZE = 1024 * 1024 * 1024
MAX_BODY_SIZE = 32 * 1024
SESSION_GAP_MS = 30 * 60 * 1000
RETENTION_MS = 365 * 24 * 60 * 60 * 1000

SCHEMA = """
CREATE TABLE IF NOT EXISTS salt (day TEXT PRIMARY KEY, salt TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS glams (name TEXT PRIMARY KEY, fullname TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    occurred_at INTEGER NOT NULL, -- milliseconds since 1970, UTC
    visitor_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    page_id TEXT NOT NULL,
    event TEXT NOT NULL,
    page_type TEXT NOT NULL,
    glam TEXT,
    subcategory TEXT,
    file TEXT,
    granularity TEXT,
    lang TEXT,
    browser_lang TEXT,
    referrer_host TEXT,
    has_client_ip INTEGER NOT NULL,
    data TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS events_occurred_at ON events (occurred_at);
CREATE INDEX IF NOT EXISTS events_visitor ON events (visitor_id, occurred_at);
CREATE INDEX IF NOT EXISTS events_page ON events (page_id);
"""

EVENT_COLUMNS = [
    "id", "occurred_at", "visitor_id", "session_id", "page_id", "event", "page_type", "glam", "subcategory",
    "file", "granularity", "lang", "browser_lang", "referrer_host", "has_client_ip", "data",
]


class Store:
    def __init__(self, path, now=lambda: int(time.time() * 1000)):
        self.now = now
        self.salt = (None, None)
        self.db = sqlite3.connect(path, isolation_level=None)
        self.db.row_factory = sqlite3.Row
        self.db.execute("PRAGMA journal_mode = WAL")
        self.db.execute("PRAGMA synchronous = NORMAL")
        self.db.execute("PRAGMA cache_size = -4096")  # 4 MB
        self.db.execute("PRAGMA busy_timeout = 2000")
        page_size = self.db.execute("PRAGMA page_size").fetchone()[0]
        self.db.execute(f"PRAGMA max_page_count = {MAX_DB_SIZE // page_size}")
        self.db.executescript(SCHEMA)

    def close(self):
        self.db.close()

    def record(self, body):
        if body["event"] == "page_view":
            self._record_page_view(body)
        else:
            self._record_action(body)

    def _daily_salt(self):
        day = datetime.fromtimestamp(self.now() / 1000, timezone.utc).strftime("%Y-%m-%d")
        if self.salt[0] != day:
            self.db.execute("INSERT OR IGNORE INTO salt VALUES (?, ?)", (day, secrets.token_hex(32)))
            row = self.db.execute("SELECT salt FROM salt WHERE day = ?", (day,)).fetchone()
            self.salt = (day, row["salt"])
            self.db.execute("DELETE FROM salt WHERE day < ?", (day,))
            self.db.execute("DELETE FROM events WHERE occurred_at < ?", (self.now() - RETENTION_MS,))
        return self.salt[1]

    def _visitor_id(self, fingerprint):
        key = self._daily_salt().encode()
        return hmac.new(key, fingerprint.encode(), hashlib.sha256).hexdigest()[:32]

    def _resolve_session(self, visitor_id, came_from, has_client_ip):
        """Find the session a page view continues, or start a new one.

        Without a client IP, different people with the same browser and language
        share a visitor id. Following the page they came from keeps their
        journeys apart.
        """
        rows = self.db.execute(
            """SELECT session_id, page_type, glam, subcategory, file FROM events
               WHERE visitor_id = ? AND occurred_at > ?
               ORDER BY occurred_at DESC, id DESC LIMIT 200""",
            (visitor_id, self.now() - SESSION_GAP_MS),
        ).fetchall()
        if came_from:
            scope = (came_from["type"], came_from["glam"], came_from["subcategory"], came_from["file"])
            for row in rows:
                if tuple(row)[1:] == scope:
                    return row["session_id"]
        if rows and (came_from or has_client_ip):
            return rows[0]["session_id"]
        return str(uuid.uuid4())

    def _record_page_view(self, body):
        page = body["page"]
        visitor_id = self._visitor_id(body["fingerprint"])
        session_id = self._resolve_session(visitor_id, body["cameFrom"], body["hasClientIp"])
        if page["glam"]:
            self.db.execute(
                """INSERT INTO glams VALUES (?, ?)
                   ON CONFLICT (name) DO UPDATE SET fullname = excluded.fullname
                   WHERE fullname <> excluded.fullname""",
                (page["glam"], body["glamName"]),
            )
        self.db.execute(
            """INSERT INTO events (occurred_at, visitor_id, session_id, page_id, event, page_type, glam, subcategory,
                 file, granularity, lang, browser_lang, referrer_host, has_client_ip)
               VALUES (?, ?, ?, ?, 'page_view', ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
            (self.now(), visitor_id, session_id, body["pageId"], page["type"], page["glam"], page["subcategory"],
             page["file"], body["granularity"], body["lang"], body["browserLang"], body["referrerHost"],
             int(body["hasClientIp"])),
        )

    def _record_action(self, body):
        """Actions inherit their session and scope from the page view they happened on."""
        self.db.execute(
            """INSERT INTO events (occurred_at, visitor_id, session_id, page_id, event, page_type, glam, subcategory,
                 file, granularity, lang, browser_lang, has_client_ip, data)
               SELECT ?, visitor_id, session_id, page_id, ?, page_type, glam, subcategory, file, ?, lang,
                 browser_lang, has_client_ip, ?
               FROM events WHERE page_id = ? AND event = 'page_view' LIMIT 1""",
            (self.now(), body["event"], body["granularity"], json.dumps(body["data"], ensure_ascii=False),
             body["pageId"]),
        )


# ---------- Receiving ----------

class Handler(BaseHTTPRequestHandler):
    timeout = 5  # seconds, so that a stuck connection can't block the others

    def do_GET(self):
        self._reply(200 if self.path == "/health" else 404)

    def do_POST(self):
        if self.path != "/events":
            return self._reply(404)
        try:
            length = int(self.headers.get("content-length", ""))
        except ValueError:
            return self._reply(411)
        if not 0 <= length <= MAX_BODY_SIZE:
            return self._reply(413)
        try:
            self.server.store.record(json.loads(self.rfile.read(length)))
        except (ValueError, KeyError, TypeError, AttributeError, sqlite3.InterfaceError, sqlite3.ProgrammingError):
            return self._reply(400)
        except sqlite3.Error as error:  # such as a full database
            print(f"Could not store an event: {error}", file=sys.stderr, flush=True)
            return self._reply(503)
        self._reply(204)

    def _reply(self, status):
        self.send_response(status)
        self.send_header("Content-Length", "0")
        self.end_headers()

    def log_message(self, *args):
        """No access log: it would only grow, and record when people visit."""


def limit_memory():
    try:
        import resource
    except ImportError:  # Windows, for development only
        return
    resource.setrlimit(resource.RLIMIT_AS, (MEMORY_LIMIT, MEMORY_LIMIT))


def serve(db_path, host, port):
    limit_memory()
    os.makedirs(os.path.dirname(os.path.abspath(db_path)), mode=0o700, exist_ok=True)
    server = HTTPServer((host, port), Handler)
    server.store = Store(db_path)
    print(f"Analytics service listening on {host}:{port}", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()
        server.store.close()


# ---------- Exporting ----------

def to_copy_value(value):
    """A value as Postgres's COPY text format writes it."""
    if value is None:
        return "\\N"
    text = str(value).replace("\\", "\\\\")
    return text.replace("\t", "\\t").replace("\n", "\\n").replace("\r", "\\r")


def to_timestamp(ms):
    return datetime.fromtimestamp(ms // 1000, timezone.utc).strftime("%Y-%m-%d %H:%M:%S") + f".{ms % 1000:03d}+00"


def write_table(out, name, columns, rows):
    out.write(f"COPY public.{name} ({', '.join(columns)}) FROM stdin;\n")
    for row in rows:
        out.write("\t".join(to_copy_value(value) for value in row) + "\n")
    out.write("\\.\n\n")


def export(db_path, output):
    """Reads row by row, so that memory use doesn't depend on the number of events."""
    if not os.path.exists(db_path):
        sys.exit(f"There is no database at {db_path}")
    db = sqlite3.connect(db_path)
    db.execute("BEGIN")  # one consistent snapshot while the service keeps writing
    events = db.execute(f"SELECT {', '.join(EVENT_COLUMNS)} FROM events ORDER BY id")
    descriptor = os.open(output, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with open(descriptor, "w", encoding="utf-8", newline="\n") as out:
        write_table(out, "analytics_events", EVENT_COLUMNS, (
            (row[0], to_timestamp(row[1]), *row[2:14], "t" if row[14] else "f", row[15]) for row in events
        ))
        write_table(out, "glams", ["name", "fullname"], db.execute("SELECT name, fullname FROM glams ORDER BY name"))
    db.close()


def main():
    parser = argparse.ArgumentParser(description="Self-hosted usage analytics")
    parser.add_argument("--db", default=DEFAULT_DB)
    commands = parser.add_subparsers(dest="command", required=True)
    serve_parser = commands.add_parser("serve", help="receive events from the web app")
    serve_parser.add_argument("--host", default="0.0.0.0")
    serve_parser.add_argument("--port", type=int, default=8082)
    export_parser = commands.add_parser("export", help="write a dump for tools/analytics-viewer.html")
    export_parser.add_argument("output")
    args = parser.parse_args()
    if args.command == "serve":
        serve(args.db, args.host, args.port)
    else:
        export(args.db, args.output)


if __name__ == "__main__":
    main()
