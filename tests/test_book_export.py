"""The trip book's agenda lines, using made-up trips."""

import io
import unittest
import xml.etree.ElementTree as ET
from zipfile import ZipFile

import book_export

BASE = {
    "day": "2027-03-04",
    "end_day": "2027-03-04",
    "start": "09:00",
    "end": "10:00",
    "title": "Pottery class",
    "kind": "Event",
    "status": "Confirmed",
}
FLIGHT = {
    "kind": "Flight",
    "title": "PDX to DEN",
    "carrier": "United Airlines",
    "flight_number": "UA 100",
    "origin_city": "Portland, Oregon, United States",
    "destination_city": "Denver, Colorado, United States",
    "departure_airport": "PDX",
    "arrival_airport": "DEN",
}
COLUMNS = """location notes confirmation_number start_zone end_zone start_utc
    end_utc reservation_role carrier flight_number origin_city destination_city
    departure_airport arrival_airport departure_terminal arrival_terminal
    departure_gate arrival_gate""".split()


def event(number=1, **values):
    return {**dict.fromkeys(COLUMNS, ""), **BASE, "id": number, **values}


def lines(*events):
    return [
        (day["label"], line.get("time", ""), line["text"])
        for day in book_export.agenda_days(list(events))
        for line in day["lines"]
    ]


class BookTest(unittest.TestCase):
    def test_items_notes_and_cancelled(self):
        days = book_export.agenda_days(
            [
                event(location="Studio 5", notes="Bring an apron\nWear old shoes"),
                event(2, title="Dropped lunch", status="Cancelled"),
                event(
                    3,
                    title="Leave for dinner",
                    kind="Transit",
                    start="18:00",
                    end_day="",
                ),
            ]
        )
        self.assertEqual([d["label"] for d in days], ["Thursday, 04 March 2027"])
        first, second = days[0]["lines"]
        self.assertEqual(first["time"], "0900-1000")
        self.assertEqual(first["text"], "Pottery class, Studio 5")
        self.assertEqual(first["details"], ["Bring an apron", "Wear old shoes"])
        self.assertEqual((second["time"], second["text"]), ("1800", "Leave for dinner"))

    def test_hotel_lines(self):
        stay = dict(kind="Lodging", location="1 Main St", confirmation_number="ABC123")
        got = book_export.agenda_days(
            [
                event(title="Inn — check-in", reservation_role="checkin", **stay),
                event(
                    2,
                    title="Inn — check-out",
                    reservation_role="checkout",
                    start="11:00",
                    **stay,
                ),
            ]
        )[0]["lines"]
        self.assertEqual(got[0]["text"], "Check in to Inn, 1 Main St")
        self.assertEqual(got[0]["confirmation"], "ABC123")
        self.assertEqual(got[1]["text"], "Check out of Inn")

    def test_flight_number_keeps_all_its_digits(self):
        for typed, printed in (
            ("7985", "7985"),
            ("UA 7985", "7985"),
            ("UA7985", "7985"),
            ("B6 123", "123"),
            ("5J 27", "27"),
        ):
            with self.subTest(typed=typed):
                text = lines(event(**{**FLIGHT, "flight_number": typed}))[0][2]
                self.assertRegex(text, rf"Flight {printed}\b")

    def test_overnight_flight_and_connection(self):
        first = event(
            **FLIGHT,
            start="22:00",
            end="01:30",
            end_day="2027-03-05",
            start_zone="America/Los_Angeles",
            start_utc="2027-03-05T06:00:00+00:00",
            end_utc="2027-03-05T08:30:00+00:00",
            departure_terminal="2",
            arrival_terminal="South",
            departure_gate="C4",
            notes="Coach Class L, Seat 12A, Food for Purchase, Boeing 737, Window shade broken",
        )
        second = event(
            2,
            **{
                **FLIGHT,
                "departure_airport": "DEN",
                "arrival_airport": "ORD",
                "origin_city": "Denver",
                "destination_city": "Chicago",
            },
            day="2027-03-05",
            end_day="2027-03-05",
            start="02:45",
            end="06:00",
            start_utc="2027-03-05T09:45:00+00:00",
            end_utc="2027-03-05T12:00:00+00:00",
        )
        thursday, friday = "Thursday, 04 March 2027", "Friday, 05 March 2027"
        self.assertEqual(
            lines(first, second),
            [
                (
                    thursday,
                    "2200",
                    "Depart Portland (PDX) on United Flight 100; Terminal 2, Gate C4; Seat 12A",
                ),
                (thursday, "", "--Overnight Flight--"),
                (friday, "0130", "Arrive Denver (DEN); South Terminal"),
                (friday, "", "1 hour 15 minute connection."),
                (friday, "0245", "Depart Denver (DEN) on United Flight 100"),
                (friday, "0600", "Arrive Chicago (ORD)"),
            ],
        )
        details = book_export.agenda_days([first])[0]["lines"][0]["details"]
        self.assertEqual(details, ["Window shade broken"])

    def test_flight_landing_on_an_earlier_date_stays_together(self):
        got = lines(event(**FLIGHT, start="08:00", end="21:00", end_day="2027-03-03"))
        self.assertEqual({label for label, _, _ in got}, {"Thursday, 04 March 2027"})
        self.assertEqual(
            got[1][1:], ("2100", "Arrive Denver (DEN) on Wednesday, 03 March 2027")
        )

    def test_connection_after_crossing_the_date_line(self):
        # Leaves Tokyo at 17:00, lands in Los Angeles at 10:00 the same day.
        first = event(
            **{**FLIGHT, "departure_airport": "HND", "arrival_airport": "LAX"},
            start="17:00",
            end="10:00",
            start_utc="2027-03-04T08:00:00+00:00",
            end_utc="2027-03-04T18:00:00+00:00",
        )
        second = event(
            2,
            **{**FLIGHT, "departure_airport": "LAX", "arrival_airport": "HNL"},
            start="12:00",
            end="16:00",
            start_utc="2027-03-04T20:00:00+00:00",
            end_utc="2027-03-05T02:00:00+00:00",
        )
        breakfast = event(
            3, start="08:00", end="09:00", start_utc="2027-03-03T23:00:00+00:00"
        )
        got = lines(breakfast, second, first)
        self.assertEqual(
            [time or text for _, time, text in got],
            ["0800-0900", "1700", "1000", "2 hour connection.", "1200", "1600"],
        )
        # An item with no time zone can't be placed exactly: that day keeps clock order.
        note = event(4, kind="Note", start="13:00", end="13:00")
        got = lines(breakfast, second, note, first)
        self.assertEqual(
            [time for _, time, _ in got if time],
            ["0800-0900", "1200", "1300", "1600", "1700", "1000"],
        )

    def test_word_file(self):
        days = book_export.agenda_days([event(title="A & B <c>", notes="One")])
        for book in ({"title": "T & U", "days": days}, {"title": "Empty", "days": []}):
            with ZipFile(io.BytesIO(book_export.word_book(book))) as z:
                for part in z.namelist():
                    ET.fromstring(z.read(part))


if __name__ == "__main__":
    unittest.main()
