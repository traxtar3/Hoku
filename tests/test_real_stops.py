"""Which cities a trip's dashboard card and heading show."""

import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import app
import itinerary


class RealStopsTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        db_file = patch.object(app, "DB", Path(tmp.name) / "stops.db")
        db_file.start()
        self.addCleanup(db_file.stop)
        app.init()
        connection = app.connect()
        self.db = connection.__enter__()
        self.addCleanup(connection.__exit__, None, None, None)
        self.tid = self.db.execute(
            "INSERT INTO trips(title,destination,start_date,end_date,state) VALUES('Test','Typed by hand','2027-03-01','2027-03-09','Planning')"
        ).lastrowid

    def cities(self, *names):
        return [
            itinerary.add_destination(self.db, self.tid, {"name": n, "zone": "UTC"})
            for n in names
        ]

    def add(self, kind, start, end, origin, dest, status="Confirmed"):
        self.db.execute(
            "INSERT INTO events(trip_id,title,kind,day,start,end_day,end,origin_id,destination_id,status) VALUES(?,?,?,?,?,?,?,?,?,?)",
            (self.tid, kind, kind, *start.split(), *end.split(), origin, dest, status),
        )

    def hotel(self, city, status="Confirmed"):
        self.db.execute(
            "INSERT INTO hotel_stays(trip_id,destination_id,title,checkin_day,checkin_time,checkout_day,checkout_time,status) VALUES(?,?,'Inn','2027-03-02','15:00','2027-03-03','11:00',?)",
            (self.tid, city, status),
        )

    def stops(self):
        trip = self.db.execute("SELECT * FROM trips WHERE id=?", (self.tid,)).fetchone()
        return itinerary.real_stops(self.db, trip)

    def test_home_and_connections_are_left_out(self):
        beach, home, hub, town, west = self.cities(
            "Beach", "Home", "Hub", "Town", "West"
        )
        self.add("Flight", "2027-03-01 17:00", "2027-03-02 06:30", home, hub)
        self.add("Flight", "2027-03-02 09:00", "2027-03-02 10:40", hub, town)
        self.hotel(beach)
        self.add("Meeting", "2027-03-03 09:00", "2027-03-03 10:00", town, town)
        # A meeting given the wrong city doesn't bring home back.
        self.add("Meeting", "2027-03-03 13:00", "2027-03-03 14:00", home, home)
        self.add("Flight", "2027-03-09 09:00", "2027-03-09 11:40", town, west)
        self.add("Flight", "2027-03-09 13:00", "2027-03-09 17:00", west, home)
        self.assertEqual(self.stops(), "Beach · Town")

    def test_plans_in_progress(self):
        # Nothing booked: every city that was added.
        home, first, second = self.cities("Home", "First", "Second")
        self.assertEqual(self.stops(), "Home · First · Second")
        # One way so far, then a second leg a few days later.
        self.add("Flight", "2027-03-01 08:00", "2027-03-01 12:00", home, first)
        self.assertEqual(self.stops(), "First · Second")
        self.add("Flight", "2027-03-04 08:00", "2027-03-04 12:00", first, second)
        self.assertEqual(self.stops(), "First · Second")

    def test_a_short_stop_counts_when_something_happens_there(self):
        home, hub, end = self.cities("Home", "Hub", "End")
        self.add("Flight", "2027-03-01 08:00", "2027-03-01 12:00", home, hub)
        self.add("Flight", "2027-03-01 20:00", "2027-03-01 22:00", hub, end)
        self.add("Meal", "2027-03-01 14:00", "2027-03-01 15:00", hub, hub, "Cancelled")
        self.hotel(hub, "Cancelled")
        self.assertEqual(self.stops(), "End")
        self.add("Meal", "2027-03-01 14:00", "2027-03-01 15:00", hub, hub)
        self.assertEqual(self.stops(), "Hub · End")

    def test_a_round_trip_from_a_city_with_a_hotel_keeps_it(self):
        base, side = self.cities("Base", "Side")
        self.add("Transit", "2027-03-03 08:00", "2027-03-03 09:00", base, side)
        self.add("Transit", "2027-03-03 18:00", "2027-03-03 19:00", side, base)
        self.hotel(base)
        self.add("Event", "2027-03-03 10:00", "2027-03-03 12:00", side, side)
        self.assertEqual(self.stops(), "Base · Side")

    def test_a_connection_after_crossing_the_date_line(self):
        # The second flight leaves at an earlier local time than the first.
        home, hub, away = self.cities("Home", "Hub", "Away")
        self.add("Flight", "2027-03-01 09:00", "2027-03-02 14:00", home, away)
        self.add("Flight", "2027-03-08 17:00", "2027-03-08 10:00", away, hub)
        self.add("Flight", "2027-03-08 12:00", "2027-03-08 16:00", hub, home)
        for day_time, utc in (
            ("2027-03-01 09:00", "2027-03-01T19:00:00+00:00"),
            ("2027-03-08 17:00", "2027-03-08T08:00:00+00:00"),
            ("2027-03-08 12:00", "2027-03-08T20:00:00+00:00"),
        ):
            self.db.execute(
                "UPDATE events SET start_utc=? WHERE day||' '||start=?", (utc, day_time)
            )
        self.assertEqual(self.stops(), "Away")

    def test_without_cities_the_typed_destination_stays(self):
        self.assertEqual(self.stops(), "Typed by hand")


if __name__ == "__main__":
    unittest.main()
