"""Flight lookup against a local fake AeroAPI server (no network)."""

import json
import os
import tempfile
import threading
import unittest
import urllib.parse
from datetime import date
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest.mock import patch

import app
import flight_data

TODAY = date(2026, 12, 5)
REQUESTS = []
HNL = {
    "code_iata": "HNL",
    "name": "Daniel K Inouye Int'l",
    "city": "Honolulu",
    "timezone": "Pacific/Honolulu",
}
SFO = {
    "code_iata": "SFO",
    "name": "San Francisco Int'l",
    "city": "San Francisco",
    "timezone": "America/Los_Angeles",
}


def live_flight(out, arrive, **extra):
    return {
        "ident": "UAL325",
        "operator": "UAL",
        "operator_iata": "UA",
        "operator_icao": "UAL",
        "flight_number": "325",
        "origin": HNL,
        "destination": SFO,
        "scheduled_out": out,
        "scheduled_in": arrive,
        "estimated_out": out,
        "estimated_in": arrive,
        "status": "Scheduled",
        "cancelled": False,
        **extra,
    }


class FakeAeroAPI(BaseHTTPRequestHandler):
    def do_GET(self):
        url = urllib.parse.urlparse(self.path)
        REQUESTS.append((url.path, dict(urllib.parse.parse_qsl(url.query))))
        if self.headers.get("x-apikey") != "good-key":
            return self.reply(401, {"title": "Unauthorized"})
        path = url.path.removeprefix("/aeroapi")
        if path == "/flights/UA325":
            body = {
                "flights": [
                    live_flight(
                        "2026-12-06T02:00:00Z",
                        "2026-12-06T07:30:00Z",
                        gate_origin="B12",
                        terminal_destination="3",
                        departure_delay=1200,
                    ),
                    # Departs the next local day: filtered out.
                    live_flight("2026-12-07T02:00:00Z", "2026-12-07T07:30:00Z"),
                ]
            }
        elif path.startswith("/schedules/"):
            body = {
                "scheduled": [
                    {
                        "ident": "UAL325",
                        "origin": "PHNL",
                        "origin_iata": "HNL",
                        "destination": "KSFO",
                        "destination_iata": "SFO",
                        "scheduled_out": "2027-03-11T02:00:00Z",
                        "scheduled_in": "2027-03-11T09:30:00Z",
                        "aircraft_type": "B39M",
                    }
                ]
            }
        elif path == "/airports/HNL":
            body = HNL
        elif path == "/airports/SFO":
            body = SFO
        elif path.startswith("/operators/"):
            body = {"name": "United Air Lines Inc.", "shortname": "United"}
        else:
            return self.reply(404, {"title": "Not found"})
        self.reply(200, body)

    def reply(self, code, body):
        data = json.dumps(body).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(data)

    def log_message(self, *args):
        pass


class FlightDataTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.server = ThreadingHTTPServer(("127.0.0.1", 0), FakeAeroAPI)
        threading.Thread(target=cls.server.serve_forever, daemon=True).start()
        cls.url = f"http://127.0.0.1:{cls.server.server_port}/aeroapi"

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()

    def setUp(self):
        REQUESTS.clear()
        flight_data._cache.clear()
        self.cfg = {"api_key": "good-key", "url": self.url}

    def test_parse_ident(self):
        self.assertEqual(flight_data.parse_ident("ua", "0325"), ("UA", "325"))
        self.assertEqual(flight_data.parse_ident("", "UA325"), ("UA", "325"))
        with self.assertRaises(ValueError):
            flight_data.parse_ident("", "325")

    def test_live_lookup_gives_local_times_gates_and_status(self):
        flights = flight_data.lookup(self.cfg, "UA", "325", "2026-12-05", TODAY)
        self.assertEqual(len(flights), 1)
        f = flights[0]
        self.assertEqual(
            (f["day"], f["start"], f["end_day"], f["end"]),
            ("2026-12-05", "16:00", "2026-12-05", "23:30"),
        )
        self.assertEqual(
            (f["departure_airport"], f["arrival_airport"], f["arrival_city"]),
            ("HNL", "SFO", "San Francisco"),
        )
        self.assertEqual((f["departure_gate"], f["arrival_terminal"]), ("B12", "3"))
        self.assertEqual(f["title"], "United UA 325 to San Francisco")
        self.assertEqual(f["status"]["departure_delay_min"], 20)
        self.assertEqual(f["source"], "live")
        path, query = REQUESTS[0]
        self.assertEqual(path, "/aeroapi/flights/UA325")
        self.assertEqual(query["ident_type"], "designator")
        self.assertLessEqual(query["end"], "2026-12-07")

    def test_future_dates_use_published_schedules(self):
        flights = flight_data.lookup(self.cfg, "UA", "325", "2027-03-10", TODAY)
        self.assertEqual(len(flights), 1)
        f = flights[0]
        self.assertEqual(
            (f["day"], f["start"], f["end_day"], f["end"], f["source"]),
            ("2027-03-10", "16:00", "2027-03-11", "01:30", "schedule"),
        )
        self.assertNotIn("status", f)
        self.assertEqual(f["arrival_zone"], "America/Los_Angeles")
        schedule = [q for p, q in REQUESTS if p.startswith("/aeroapi/schedules/")]
        self.assertEqual(schedule[0]["airline"], "UA")
        self.assertEqual(schedule[0]["flight_number"], "325")
        with self.assertRaisesRegex(ValueError, "year ahead"):
            flight_data.lookup(self.cfg, "UA", "325", "2028-03-10", TODAY)

    def test_missing_and_rejected_keys(self):
        with self.assertRaisesRegex(ValueError, "isn't set up"):
            flight_data.lookup(
                {**self.cfg, "api_key": ""}, "UA", "325", "2026-12-05", TODAY
            )
        with self.assertRaisesRegex(ValueError, "didn't accept"):
            flight_data.lookup(
                {**self.cfg, "api_key": "bad"}, "UA", "325", "2026-12-05", TODAY
            )

    def test_status_only_inside_the_live_window(self):
        event = {
            "day": "2027-03-10",
            "carrier": "United",
            "flight_number": "UA 325",
            "departure_airport": "HNL",
        }
        self.assertIsNone(flight_data.status(self.cfg, event, TODAY))
        self.assertEqual(REQUESTS, [])
        live = flight_data.status(self.cfg, {**event, "day": "2026-12-05"}, TODAY)
        self.assertEqual(live["status"]["summary"], "Scheduled")

    def test_settings_keep_the_key_on_the_server(self):
        with tempfile.TemporaryDirectory() as temp, patch.object(
            app, "DB", Path(temp) / "test.db"
        ), patch.dict(os.environ, {"HOKU_FLIGHTAWARE_KEY": ""}):
            app.init()
            with app.connect() as db:
                self.assertFalse(
                    flight_data.public(flight_data.config(db))["api_key_set"]
                )
                cfg = flight_data.save(db, {"api_key": "good-key"})
                self.assertEqual(
                    flight_data.public(cfg),
                    {"api_key_set": True, "provider": "FlightAware AeroAPI"},
                )
                # A blank key keeps the saved one; clearing removes it.
                self.assertEqual(
                    flight_data.save(db, {"api_key": ""})["api_key"], "good-key"
                )
                cfg = flight_data.save(db, {"api_key": "", "clear_api_key": True})
                self.assertEqual(cfg["api_key"], "")
                with self.assertRaises(ValueError):
                    flight_data.save(db, {"api_key": "has spaces"})

    def test_adding_a_flight_places_both_cities_and_refuses_duplicates(self):
        flight = flight_data.lookup(self.cfg, "UA", "325", "2026-12-05", TODAY)[0]
        with tempfile.TemporaryDirectory() as temp, patch.object(
            app, "DB", Path(temp) / "test.db"
        ):
            app.init()
            with app.connect() as db:
                db.execute(
                    "UPDATE trips SET start_date='2026-12-01',end_date='2026-12-10' WHERE id=1"
                )
                trip = db.execute("SELECT * FROM trips WHERE id=1").fetchone()
                eid = flight_data.add(db, trip, flight, "ABC123", app.TYPES)
                event = db.execute("SELECT * FROM events WHERE id=?", (eid,)).fetchone()
                zones = {
                    r["id"]: r["zone"]
                    for r in db.execute(
                        "SELECT id,zone FROM destinations WHERE trip_id=1"
                    )
                }
                self.assertEqual(
                    (event["kind"], event["day"], event["start"], event["end"]),
                    ("Flight", "2026-12-05", "16:00", "23:30"),
                )
                self.assertEqual(zones[event["origin_id"]], "Pacific/Honolulu")
                self.assertEqual(zones[event["destination_id"]], "America/Los_Angeles")
                self.assertEqual(
                    (
                        event["status"],
                        event["confirmation_number"],
                        event["departure_gate"],
                    ),
                    ("Confirmed", "ABC123", "B12"),
                )
                with self.assertRaisesRegex(ValueError, "already on the agenda"):
                    flight_data.add(db, trip, flight, "", app.TYPES)


if __name__ == "__main__":
    unittest.main()
