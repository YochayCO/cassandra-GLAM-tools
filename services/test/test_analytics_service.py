"""Run with: python3 services/test/test_analytics_service.py"""
import http.client
import json
import os
import sys
import tempfile
import threading
import unittest
from http.server import HTTPServer

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))
import analytics_service as service

MINUTE = 60 * 1000
DAY = 24 * 60 * MINUTE


def page(type, glam=None, subcategory=None, file=None):
    return {"type": type, "glam": glam, "subcategory": subcategory, "file": file}


def view(page_id, scope, came_from=None, fingerprint="visitor", has_client_ip=False):
    return {
        "event": "page_view", "pageId": page_id, "granularity": None, "fingerprint": fingerprint,
        "hasClientIp": has_client_ip, "page": scope, "glamName": scope["glam"] and f"Museum {scope['glam']}",
        "cameFrom": came_from, "lang": "he", "browserLang": "he", "referrerHost": None,
    }


class AnalyticsTest(unittest.TestCase):
    def setUp(self):
        self.folder = tempfile.TemporaryDirectory()
        self.path = os.path.join(self.folder.name, "analytics.db")
        self.time = 1_800_000_000_000
        self.store = service.Store(self.path, now=lambda: self.time)

    def tearDown(self):
        self.store.close()
        self.folder.cleanup()

    def rows(self, columns="*"):
        return [tuple(row) for row in self.store.db.execute(f"SELECT {columns} FROM events ORDER BY id")]

    def test_action_inherits_the_scope_of_its_page(self):
        self.store.record(view("a", page("usage", "IMJ", "Coins")))
        self.store.record({"event": "sort_change", "pageId": "a", "granularity": "month", "data": {"order": "by_num"}})
        self.store.record({"event": "help_open", "pageId": "unknown", "granularity": None, "data": {}})
        self.assertEqual(self.rows("event, page_type, glam, subcategory, granularity"), [
            ("page_view", "usage", "IMJ", "Coins", None), ("sort_change", "usage", "IMJ", "Coins", "month")])
        self.assertEqual(len(set(self.rows("session_id"))), 1)

    def test_sessions_follow_the_previous_page(self):
        home, about, overview = page("home"), page("about"), page("overview", "IMJ")
        self.store.record(view("a", home))
        self.store.record(view("b", about))  # someone else with the same browser
        self.store.record(view("c", overview, came_from=home))
        sessions = [row[0] for row in self.rows("session_id")]
        self.assertNotEqual(sessions[0], sessions[1])
        self.assertEqual(sessions[0], sessions[2])

    def test_session_ends_after_30_quiet_minutes(self):
        self.store.record(view("a", page("home"), has_client_ip=True))
        self.time += 29 * MINUTE
        self.store.record(view("b", page("about"), has_client_ip=True))
        self.time += 31 * MINUTE
        self.store.record(view("c", page("about"), has_client_ip=True))
        sessions = [row[0] for row in self.rows("session_id")]
        self.assertEqual(sessions[0], sessions[1])
        self.assertNotEqual(sessions[1], sessions[2])

    def test_visitors_cannot_be_linked_across_days(self):
        self.store.record(view("a", page("home")))
        self.time += DAY
        self.store.record(view("b", page("home")))
        self.assertEqual(len(set(self.rows("visitor_id"))), 2)
        self.assertEqual(self.store.db.execute("SELECT COUNT(*) FROM salt").fetchone()[0], 1)

    def test_fingerprint_is_not_stored(self):
        self.store.record(view("a", page("home"), fingerprint="203.0.113.9|SecretBrowser"))
        self.store.db.execute("PRAGMA wal_checkpoint(TRUNCATE)")
        with open(self.path, "rb") as file:
            content = file.read()
        self.assertNotIn(b"203.0.113.9", content)
        self.assertNotIn(b"SecretBrowser", content)

    def test_events_are_deleted_after_a_year(self):
        self.store.record(view("a", page("home")))
        self.time += 366 * DAY
        self.store.record(view("b", page("home")))
        self.assertEqual(self.rows("page_id"), [("b",)])

    def test_export_escapes_values(self):
        self.store.record(view("a", page("file", "IMJ", file="מטבע\\t\tx.jpg")))
        output = os.path.join(self.folder.name, "dump.sql")
        service.export(self.path, output)
        with open(output, encoding="utf-8") as file:
            dump = file.read()
        self.assertIn("\tמטבע\\\\t\\tx.jpg\t", dump)
        self.assertIn("2027-01-15 08:00:00.000+00", dump)
        self.assertIn("COPY public.glams (name, fullname) FROM stdin;\nIMJ\tMuseum IMJ\n\\.", dump)


class ServerTest(unittest.TestCase):
    def setUp(self):
        self.folder = tempfile.TemporaryDirectory()
        ready = threading.Event()

        def run():
            self.server = HTTPServer(("127.0.0.1", 0), service.Handler)
            self.server.store = service.Store(os.path.join(self.folder.name, "a.db"))
            ready.set()
            self.server.serve_forever()
            self.server.store.close()

        self.thread = threading.Thread(target=run)
        self.thread.start()
        ready.wait()

    def tearDown(self):
        self.server.shutdown()
        self.thread.join()
        self.server.server_close()
        self.folder.cleanup()

    def post(self, body, path="/events"):
        connection = http.client.HTTPConnection(*self.server.server_address, timeout=5)
        connection.request("POST", path, body)
        status = connection.getresponse().status
        connection.close()
        return status

    def test_statuses(self):
        self.assertEqual(self.post(json.dumps(view("a", page("home")))), 204)
        for bad in ["", "not json", "[]", "null", "{}", '{"event": "page_view"}']:
            self.assertEqual(self.post(bad), 400, bad)
        self.assertEqual(self.post(json.dumps(view(["list"], page("home")))), 400)
        self.assertEqual(self.post("x" * (service.MAX_BODY_SIZE + 1)), 413)
        self.assertEqual(self.post("{}", "/other"), 404)
        self.assertEqual(self.post(json.dumps(view("b", page("home")))), 204)


if __name__ == "__main__":
    unittest.main()
