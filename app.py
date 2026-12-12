"""Hoku HTTP server: database setup and migrations, API routes and retention."""

import json
import os
import re
import sqlite3
import time
from datetime import datetime
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlsplit
import ai
import itinerary
import intake
import address_search
import flight_data
import doc_reader
import doc_worker
import assistant
import access_demo
import sample_data
import location_reference
import book_export
import trip_notes
import importlib.util
from hoku_env import env

ROOT = Path(__file__).resolve().parent


def _db_file(name, old_name):
    """instance/<name>, or the pre-rename instance/<old_name> if only that exists."""
    new, old = ROOT / "instance" / name, ROOT / "instance" / old_name
    return old if old.exists() and not new.exists() else new


DB = Path(env("DB", "") or _db_file("hoku.db", "access-demo.db"))
STATIC = ROOT / "static"
TYPES = {
    "Flight",
    "Lodging",
    "Meeting",
    "Transit",
    "Meal",
    "Personal",
    "Other",
    "Tour",
    "Restaurant",
    "Car rental",
    "Event",
    "Transportation",
    "Note",
}
STATES = {"Proposed", "Planning", "Ready", "In progress", "Complete", "Cancelled"}
REFERENCE_ALPHABET = "ACDEFHJKMNPQRTUVWXY3479"


def migrate_trip_references(db):
    if "trip_reference" not in {
        r["name"] for r in db.execute("PRAGMA table_info(trips)")
    }:
        db.execute(
            "ALTER TABLE trips ADD COLUMN trip_reference TEXT NOT NULL DEFAULT ''"
        )
    db.execute(
        "CREATE UNIQUE INDEX IF NOT EXISTS trip_reference_unique ON trips(trip_reference) WHERE trip_reference<>''"
    )
    # Each candidate is independent of itinerary content. Retry if already assigned.
    char = f"substr('{REFERENCE_ALPHABET}',1+((random() & 2147483647)%{len(REFERENCE_ALPHABET)}),1)"
    candidate = "||".join([char] * 6)
    select = f"""(WITH RECURSIVE candidates(code) AS (
        SELECT {candidate} UNION ALL SELECT {candidate} FROM candidates
        WHERE EXISTS(SELECT 1 FROM trips WHERE trip_reference=code)
        ) SELECT code FROM candidates WHERE NOT EXISTS(SELECT 1 FROM trips WHERE trip_reference=code) LIMIT 1)"""
    for row in db.execute("SELECT id FROM trips WHERE trip_reference='' ").fetchall():
        db.execute(f"UPDATE trips SET trip_reference={select} WHERE id=?", (row["id"],))
    db.execute(
        f"""CREATE TRIGGER IF NOT EXISTS assign_trip_reference AFTER INSERT ON trips
        WHEN NEW.trip_reference='' BEGIN UPDATE trips SET trip_reference={select} WHERE id=NEW.id; END"""
    )


class Connection(sqlite3.Connection):
    """Closes at the end of its `with` block.

    sqlite3's own context manager only commits or rolls back. Left open, the
    connections pile up until the server runs out of file handles.
    """

    def __exit__(self, *exc):
        try:
            return super().__exit__(*exc)
        finally:
            self.close()


def connect():
    DB.parent.mkdir(parents=True, exist_ok=True)
    db = sqlite3.connect(DB, factory=Connection)
    db.row_factory = sqlite3.Row
    db.execute("PRAGMA foreign_keys=ON")
    return db


def init():
    # The travelers table is retired (people come from trip sharing) but kept so
    # existing databases stay compatible; trips may still have rows in it.
    with connect() as db:
        db.executescript(
            """CREATE TABLE IF NOT EXISTS trips(
          id INTEGER PRIMARY KEY, title TEXT NOT NULL, destination TEXT NOT NULL,
          start_date TEXT NOT NULL, end_date TEXT NOT NULL, state TEXT NOT NULL,
          description TEXT NOT NULL DEFAULT '', deleted_at TEXT);
        CREATE TABLE IF NOT EXISTS events(id INTEGER PRIMARY KEY, trip_id INTEGER NOT NULL REFERENCES trips(id),
          title TEXT NOT NULL, kind TEXT NOT NULL, day TEXT NOT NULL, start TEXT NOT NULL,
          end TEXT NOT NULL, location TEXT NOT NULL DEFAULT '', notes TEXT NOT NULL DEFAULT '',
          status TEXT NOT NULL DEFAULT 'Tentative', confirmation_number TEXT NOT NULL DEFAULT '');
        CREATE TABLE IF NOT EXISTS changes(id INTEGER PRIMARY KEY, trip_id INTEGER NOT NULL REFERENCES trips(id),
          detail TEXT NOT NULL, created TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);
        CREATE TABLE IF NOT EXISTS travelers(id INTEGER PRIMARY KEY, trip_id INTEGER NOT NULL REFERENCES trips(id), name TEXT NOT NULL, role TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY, value TEXT NOT NULL);"""
        )
        if "deleted_at" not in {
            r["name"] for r in db.execute("PRAGMA table_info(trips)")
        }:
            db.execute("ALTER TABLE trips ADD COLUMN deleted_at TEXT")
        if "purge_after" not in {
            r["name"] for r in db.execute("PRAGMA table_info(trips)")
        }:
            db.execute("ALTER TABLE trips ADD COLUMN purge_after TEXT")
        if "auto_archive_after_end" not in {
            r["name"] for r in db.execute("PRAGMA table_info(trips)")
        }:
            db.execute(
                "ALTER TABLE trips ADD COLUMN auto_archive_after_end INTEGER NOT NULL DEFAULT 0"
            )
        # Retired column: kept so existing databases stay compatible; no longer read.
        if "personal_civilian_calendar" not in {
            r["name"] for r in db.execute("PRAGMA table_info(trips)")
        }:
            db.execute(
                "ALTER TABLE trips ADD COLUMN personal_civilian_calendar INTEGER NOT NULL DEFAULT 0"
            )
        migrate_trip_references(db)
        db.execute(
            "UPDATE trips SET purge_after=datetime(deleted_at,'+180 days') WHERE deleted_at IS NOT NULL AND purge_after IS NULL"
        )
        if "actor_email" not in {
            r["name"] for r in db.execute("PRAGMA table_info(changes)")
        }:
            db.execute("ALTER TABLE changes ADD COLUMN actor_email TEXT")
        if "confirmation_number" not in {
            r["name"] for r in db.execute("PRAGMA table_info(events)")
        }:
            db.execute(
                "ALTER TABLE events ADD COLUMN confirmation_number TEXT NOT NULL DEFAULT ''"
            )
        itinerary.migrate(db)
        intake.migrate(db)
        doc_reader.migrate(db)
        db.execute("UPDATE trips SET state='Planning' WHERE state='Approved'")
        access_demo.migrate(db)
        trip_notes.migrate(db)
        # Migrate only the explicitly fictional benchmark placeholders, never infer real identifiers.
        fixture = db.execute(
            "SELECT value FROM settings WHERE key='fictional_book_benchmark_v1'"
        ).fetchone()
        if (
            fixture
            and not db.execute(
                "SELECT 1 FROM settings WHERE key='confirmation_migration_v1'"
            ).fetchone()
        ):
            for row in db.execute(
                "SELECT id,notes FROM events WHERE trip_id=? AND confirmation_number=''",
                (fixture[0],),
            ).fetchall():
                match = re.fullmatch(
                    r"Reservation: (DEMO-[A-Z0-9]+)(?:; (.*))?", row["notes"]
                )
                if match:
                    db.execute(
                        "UPDATE events SET confirmation_number=?,notes=? WHERE id=?",
                        (match[1], match[2] or "", row["id"]),
                    )
            db.execute("INSERT INTO settings VALUES('confirmation_migration_v1','1')")
        if not db.execute("SELECT 1 FROM settings WHERE key='initialized'").fetchone():
            tid = db.execute(
                "INSERT INTO trips(title,destination,start_date,end_date,state,description) VALUES(?,?,?,?,?,?)",
                (
                    "Community arts conference",
                    "Sample City",
                    "2027-02-10",
                    "2027-02-12",
                    "Planning",
                    "Fictional demonstration • review community arts initiatives",
                ),
            ).lastrowid
            db.executemany(
                "INSERT INTO events(trip_id,title,kind,day,start,end,location,notes,status) VALUES(?,?,?,?,?,?,?,?,?)",
                [
                    (
                        tid,
                        "Hotel check-in",
                        "Lodging",
                        "2027-02-10",
                        "15:00",
                        "15:30",
                        "Example Hotel",
                        "",
                        "Confirmed",
                    ),
                    (
                        tid,
                        "Conference opening",
                        "Meeting",
                        "2027-02-11",
                        "09:00",
                        "10:00",
                        "Example Conference Center",
                        "Review the program before arrival.",
                        "Confirmed",
                    ),
                    (
                        tid,
                        "Working lunch",
                        "Meal",
                        "2027-02-11",
                        "12:00",
                        "13:00",
                        "Conference Center",
                        "",
                        "Tentative",
                    ),
                    (
                        tid,
                        "Hotel check-out",
                        "Lodging",
                        "2027-02-12",
                        "08:00",
                        "08:30",
                        "Example Hotel",
                        "",
                        "Confirmed",
                    ),
                ],
            )
            db.execute("INSERT INTO settings VALUES('initialized','1')")
            db.execute(
                "INSERT INTO demo_trip_owners VALUES(?,'alex@example.invalid')",
                (tid,),
            )
            db.execute(
                "INSERT INTO demo_trip_grants VALUES(?,'casey@example.invalid','read',0)",
                (tid,),
            )
            sample_data.seed(db, tid)
        sample_data.seed_event_bio(db)


def clean(value, limit=500):
    if not isinstance(value, str) or len(value) > limit:
        raise ValueError("Invalid text field")
    return value.strip()


def date(value):
    return datetime.strptime(value, "%Y-%m-%d").date().isoformat()


def clock(value):
    return datetime.strptime(value, "%H:%M").strftime("%H:%M")


def edit_trip(db, trip, p):
    tid = trip["id"]
    title = clean(p["title"])
    begin, end = date(p["start_date"]), date(p["end_date"])
    state = p.get("state", trip["state"])
    if not title or end < begin or state not in STATES:
        raise ValueError("Invalid trip dates, title or status")
    outside = db.execute(
        "SELECT COUNT(*) FROM events WHERE trip_id=? AND deleted_at IS NULL AND (day<? OR day>? OR COALESCE(NULLIF(end_day,''),day)<? OR COALESCE(NULLIF(end_day,''),day)>?)",
        (tid, begin, end, begin, end),
    ).fetchone()[0]
    if outside:
        raise ValueError(
            f"{outside} agenda item(s) would fall outside the revised trip dates. Adjust them before shortening the trip."
        )
    if db.execute(
        "SELECT 1 FROM hotel_stays WHERE trip_id=? AND deleted_at IS NULL AND (checkin_day<? OR checkout_day>?)",
        (tid, begin, end),
    ).fetchone():
        raise ValueError("A hotel stay would fall outside the revised trip dates.")
    destinations = p.get("destinations")
    if destinations is not None:
        if not isinstance(destinations, list) or len(destinations) > 30:
            raise ValueError("Invalid destinations")
        wanted = [itinerary.destination_data(d) for d in destinations]
        if len(set(wanted)) != len(wanted):
            raise ValueError("Duplicate destinations")
        old = db.execute(
            "SELECT * FROM destinations WHERE trip_id=?", (tid,)
        ).fetchall()
        for row in old:
            if (row["name"], row["zone"]) not in wanted:
                if (
                    db.execute(
                        "SELECT 1 FROM events WHERE trip_id=? AND (origin_id=? OR destination_id=?)",
                        (tid, row["id"], row["id"]),
                    ).fetchone()
                    or db.execute(
                        "SELECT 1 FROM hotel_stays WHERE trip_id=? AND destination_id=?",
                        (tid, row["id"]),
                    ).fetchone()
                ):
                    raise ValueError(
                        "A city is used by an agenda item or hotel; retain it until those items are changed."
                    )
                db.execute("DELETE FROM destinations WHERE id=?", (row["id"],))
        for position, (name, zone) in enumerate(wanted, 1):
            did = itinerary.add_destination(db, tid, {"name": name, "zone": zone})
            db.execute("UPDATE destinations SET position=? WHERE id=?", (position, did))
        destination = itinerary.summary_destinations(db, tid) or clean(
            p.get("destination", trip["destination"])
        )
    else:
        destination = clean(p.get("destination", trip["destination"]))
    if not destination:
        raise ValueError("Destination required")
    description = clean(p.get("description", trip["description"]), 2000)
    db.execute(
        "UPDATE trips SET title=?,destination=?,start_date=?,end_date=?,state=?,description=? WHERE id=?",
        (title, destination, begin, end, state, description, tid),
    )
    fields = itinerary.changed_fields(
        trip,
        dict(
            title=title,
            destination=destination,
            start_date=begin,
            end_date=end,
            state=state,
            description=description,
        ),
    )
    if fields:
        db.execute(
            "INSERT INTO changes(trip_id,detail) VALUES(?,?)",
            (tid, "Trip details updated: " + ", ".join(fields)),
        )


def change_trip_lifecycle(db, trip, payload):
    action = payload.get("action")
    tid = trip["id"]
    if action == "status":
        state = payload.get("state")
        if not isinstance(state, str) or state not in STATES:
            raise ValueError("Invalid trip status")
        if trip["deleted_at"]:
            raise ValueError("Restore the trip before editing its status")
        if state == trip["state"]:
            return
        db.execute("UPDATE trips SET state=? WHERE id=?", (state, tid))
        detail = f"Status: {trip['state']} → {state}"
    elif action == "delete":
        if trip["deleted_at"]:
            return
        db.execute(
            "UPDATE trips SET deleted_at=CURRENT_TIMESTAMP,purge_after=datetime('now','+180 days') WHERE id=?",
            (tid,),
        )
        detail = "Trip moved to deleted trips"
    elif action == "restore":
        if not trip["deleted_at"]:
            return
        db.execute(
            "UPDATE trips SET deleted_at=NULL,purge_after=NULL WHERE id=?", (tid,)
        )
        detail = "Trip restored"
    elif action == "purge":
        if not trip["deleted_at"] or payload.get("confirmation") != "DELETE":
            raise ValueError(
                "Only a deleted trip can be permanently deleted; enter DELETE to confirm."
            )
        for table in (
            "demo_acknowledgments",
            "demo_trip_grants",
            "demo_trip_owners",
        ):
            db.execute(f"DELETE FROM {table} WHERE trip_id=?", (tid,))
        db.execute(
            "DELETE FROM document_agenda WHERE trip_id=? OR document_id IN (SELECT id FROM documents WHERE trip_id=?)",
            (tid, tid),
        )
        for table in (
            "preparation_proposals",
            "documents",
            "events",
            "hotel_stays",
            "destinations",
            "travelers",
            "changes",
            "trip_notes",
        ):
            db.execute(f"DELETE FROM {table} WHERE trip_id=?", (tid,))
        db.execute("DELETE FROM trips WHERE id=?", (tid,))
        return
    else:
        raise ValueError("Invalid trip action")
    db.execute("INSERT INTO changes(trip_id,detail) VALUES(?,?)", (tid, detail))


def purge_expired_trips(db):
    """Archive transferred trips when due, then purge expired archives."""
    db.execute("BEGIN IMMEDIATE")
    due = db.execute(
        "SELECT * FROM trips WHERE auto_archive_after_end=1 AND deleted_at IS NULL AND date(end_date,'+30 days')<=date('now')"
    ).fetchall()
    for trip in due:
        change_trip_lifecycle(db, trip, {"action": "delete"})
        db.execute(
            "UPDATE trips SET auto_archive_after_end=0 WHERE id=?", (trip["id"],)
        )
    expired = db.execute(
        "SELECT * FROM trips WHERE deleted_at IS NOT NULL AND purge_after IS NOT NULL AND purge_after<=CURRENT_TIMESTAMP"
    ).fetchall()
    for trip in expired:
        change_trip_lifecycle(db, trip, {"action": "purge", "confirmation": "DELETE"})
    db.commit()
    return len(expired)


def apply_existing_retention(db):
    """Explicitly requested one-time cleanup of already deleted records only."""
    db.execute("BEGIN IMMEDIATE")
    if "purge_after" not in {r["name"] for r in db.execute("PRAGMA table_info(trips)")}:
        db.execute("ALTER TABLE trips ADD COLUMN purge_after TEXT")
    db.execute(
        "UPDATE trips SET purge_after=datetime(deleted_at,'+180 days') WHERE deleted_at IS NOT NULL"
    )
    documents = db.execute(
        "SELECT id,trip_id FROM documents WHERE deleted_at IS NOT NULL"
    ).fetchall()
    for doc in documents:
        intake.document_lifecycle(db, doc["trip_id"], doc["id"], "remove")
    deleted = db.execute(
        "SELECT * FROM events WHERE deleted_at IS NOT NULL ORDER BY id"
    ).fetchall()
    removed = 0
    skipped = 0
    for event in deleted:
        if not db.execute(
            "SELECT 1 FROM events WHERE id=? AND deleted_at IS NOT NULL", (event["id"],)
        ).fetchone():
            continue
        if event["reservation_id"] and (
            db.execute(
                "SELECT 1 FROM events WHERE trip_id=? AND reservation_id=? AND deleted_at IS NULL",
                (event["trip_id"], event["reservation_id"]),
            ).fetchone()
            or db.execute(
                "SELECT 1 FROM hotel_stays WHERE id=? AND trip_id=? AND deleted_at IS NULL",
                (event["reservation_id"], event["trip_id"]),
            ).fetchone()
        ):
            skipped += 1
            continue
        count = db.execute(
            "SELECT count(*) FROM events WHERE trip_id=? AND "
            + ("reservation_id=?" if event["reservation_id"] else "id=?"),
            (event["trip_id"], event["reservation_id"] or event["id"]),
        ).fetchone()[0]
        trip = db.execute(
            "SELECT * FROM trips WHERE id=?", (event["trip_id"],)
        ).fetchone()
        itinerary.event_action(db, trip, {"id": event["id"], "action": "delete"})
        removed += count
    db.commit()
    return {
        "documents": len(documents),
        "agenda_items": removed,
        "skipped": skipped,
        "trips": purge_expired_trips(db),
    }


def ai_settings(cfg):
    """AI settings for the admin console; never includes the API key."""
    return {
        "config": ai.public(cfg),
        "tasks": [{"key": k, "label": v["label"]} for k, v in ai.TASKS.items()],
    }


class RetentionServer(ThreadingHTTPServer):
    next_retention_check = 0

    def service_actions(self):
        now = time.monotonic()
        if now < self.next_retention_check:
            return
        self.next_retention_check = now + 60
        try:
            with connect() as db:
                purge_expired_trips(db)
        except sqlite3.Error:
            print("Retention maintenance failed; will retry.", flush=True)


class Handler(BaseHTTPRequestHandler):
    def send(
        self, code, content, kind="application/json", disposition=None, cookie=None
    ):
        body = json.dumps(content).encode() if kind == "application/json" else content
        self.send_response(code)
        self.send_header("Content-Type", kind)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        if disposition:
            self.send_header("Content-Disposition", disposition)
        if cookie:
            self.send_header("Set-Cookie", cookie)
        self.send_header(
            "Content-Security-Policy",
            "default-src 'self'; frame-ancestors 'none'; base-uri 'none'",
        )
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        path = urlsplit(self.path).path
        if path == "/api/health":
            return self.send(
                200,
                {
                    "status": "ok",
                    "mode": "local-demo",
                    "features": [
                        "confirmation_number",
                        "trip_lifecycle",
                        "multi_destination",
                        "document_intake",
                        "document_lifecycle",
                    ],
                    "pdf_text_extraction": importlib.util.find_spec("pypdf")
                    is not None,
                },
            )
        if path == "/api/zones":
            return self.send(200, itinerary.zones())
        if path == "/api/session":
            with connect() as db:
                user = access_demo.current(db, self.headers)
                real = access_demo.signed_in(db, self.headers)
                return self.send(
                    200,
                    {
                        "user": user,
                        "users": access_demo.users(db),
                        "delegates": (
                            access_demo.delegates(db, real["email"]) if real else []
                        ),
                        "can_act_for": (
                            access_demo.principals(db, real["email"]) if real else []
                        ),
                        **(
                            {"managed_users": access_demo.managed_users(db)}
                            if user and user["role"] == "admin"
                            else {}
                        ),
                    },
                )
        if path == "/api/trips":
            with connect() as db:
                rows = [
                    dict(r)
                    for r in db.execute("SELECT * FROM trips ORDER BY start_date")
                ]
                user = access_demo.current(db, self.headers)
                if not user:
                    return self.send(401, {"error": "Sign in required"})
                rows = [
                    {
                        **r,
                        **access_demo.info(db, r["id"], user),
                        "destination": itinerary.real_stops(db, r),
                    }
                    for r in rows
                    if access_demo.rights(db, r["id"], user)
                ]
                return self.send(200, rows)
        if path == "/api/admin/ai":
            with connect() as db:
                user = access_demo.current(db, self.headers)
                if not user or user["role"] != "admin":
                    return self.send(403, {"error": "Administrator required"})
                return self.send(200, ai_settings(ai.config(db)))
        if path == "/api/admin/flight-data":
            with connect() as db:
                user = access_demo.current(db, self.headers)
                if not user or user["role"] != "admin":
                    return self.send(403, {"error": "Administrator required"})
                return self.send(200, flight_data.public(flight_data.config(db)))
        if path == "/api/personal-calendar":
            # The signed-in user's own travel: trips they own or attend.
            with connect() as db:
                user = access_demo.current(db, self.headers)
                if not user:
                    return self.send(401, {"error": "Sign in required"})
                return self.send(
                    200,
                    [
                        dict(r)
                        for r in db.execute(
                            """SELECT t.id,t.title,t.start_date,t.end_date FROM trips t
                    WHERE t.deleted_at IS NULL AND t.state<>'Cancelled' AND (
                      EXISTS(SELECT 1 FROM demo_trip_owners o WHERE o.trip_id=t.id AND o.email=?)
                      OR EXISTS(SELECT 1 FROM demo_trip_grants g WHERE g.trip_id=t.id AND g.email=? AND g.attendee=1))
                    ORDER BY t.start_date,t.id""",
                            (user["email"], user["email"]),
                        )
                    ],
                )
        book_route = re.fullmatch(r"/api/trips/(\d+)/personal-book(\.docx)?", path)
        if book_route:
            with connect() as db:
                user = access_demo.current(db, self.headers)
                if not user:
                    return self.send(401, {"error": "Sign in required"})
                tid = int(book_route[1])
                record = db.execute(
                    """SELECT t.id,t.trip_reference,t.title
                    FROM trips t WHERE t.id=? AND t.deleted_at IS NULL""",
                    (tid,),
                ).fetchone()
                if not record or not access_demo.rights(db, tid, user):
                    return self.send(
                        404, {"error": "Trip book is unavailable for this record"}
                    )
                events = db.execute(
                    """SELECT e.*,
                    o.name AS origin_city,d.name AS destination_city FROM events e
                    LEFT JOIN destinations o ON o.id=e.origin_id
                    LEFT JOIN destinations d ON d.id=e.destination_id
                    WHERE e.trip_id=? AND e.deleted_at IS NULL ORDER BY e.day,e.start,e.id""",
                    (tid,),
                )
                book = {
                    **dict(record),
                    "days": book_export.agenda_days([dict(e) for e in events]),
                }
                if book_route[2]:
                    return self.send(
                        200,
                        book_export.word_book(book),
                        "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
                        f'attachment; filename="hoku-trip-book-{record["trip_reference"]}.docx"',
                    )
                return self.send(200, book)
        parts = path.strip("/").split("/")
        if (
            len(parts) in (5, 6)
            and parts[:2] == ["api", "trips"]
            and parts[2].isdigit()
            and parts[3] == "documents"
            and parts[4].isdigit()
        ):
            with connect() as db:
                tid, did = int(parts[2]), int(parts[4])
                trip = db.execute(
                    "SELECT deleted_at FROM trips WHERE id=?", (tid,)
                ).fetchone()
                if not access_demo.rights(
                    db, tid, access_demo.current(db, self.headers)
                ):
                    return self.send(404, {"error": "Trip not found"})
                if not trip or trip["deleted_at"]:
                    return self.send(404, {"error": "Trip not found"})
                if len(parts) == 6 and parts[5] in {"source", "view"}:
                    row = db.execute(
                        "SELECT filename,original FROM documents WHERE trip_id=? AND id=? AND deleted_at IS NULL",
                        (tid, did),
                    ).fetchone()
                    if not row:
                        return self.send(404, {"error": "Document not found"})
                    ext = Path(row["filename"]).suffix.lower()
                    mime = {
                        ".pdf": "application/pdf",
                        ".png": "image/png",
                        ".jpg": "image/jpeg",
                        ".jpeg": "image/jpeg",
                        ".webp": "image/webp",
                        ".txt": "text/plain; charset=utf-8",
                        ".md": "text/plain; charset=utf-8",
                        ".eml": "text/plain; charset=utf-8",
                    }.get(ext)
                    inline = parts[5] == "view" and mime is not None
                    return self.send(
                        200,
                        row["original"],
                        mime if inline else "application/octet-stream",
                        f'{"inline" if inline else "attachment"}; filename="document-{did}{ext}"',
                    )
                if len(parts) == 5:
                    try:
                        doc = intake.get_doc(db, tid, did)
                        return self.send(200, doc)
                    except ValueError:
                        return self.send(404, {"error": "Document not found"})
        if re.fullmatch(r"/api/trips/\d+/notes", path):
            with connect() as db:
                tid = int(parts[2])
                user = access_demo.current(db, self.headers)
                if (
                    not access_demo.rights(db, tid, user)
                    or not db.execute(
                        "SELECT 1 FROM trips WHERE id=? AND deleted_at IS NULL", (tid,)
                    ).fetchone()
                ):
                    return self.send(404, {"error": "Trip not found"})
                return self.send(200, trip_notes.get(db, tid))
        if len(parts) == 3 and parts[:2] == ["api", "trips"] and parts[2].isdigit():
            with connect() as db:
                t = db.execute("SELECT * FROM trips WHERE id=?", (parts[2],)).fetchone()
                if not t:
                    return self.send(404, {"error": "Trip not found"})
                result = dict(t)
                user = access_demo.current(db, self.headers)
                if not access_demo.rights(db, t["id"], user):
                    return self.send(404, {"error": "Trip not found"})
                result.update(access_demo.info(db, t["id"], user))
                result["destination"] = itinerary.real_stops(db, t)
                result["unread_changes"] = access_demo.unread(db, t["id"], user)
                result["attendees"] = access_demo.attendees(db, t["id"])
                result["notes"] = trip_notes.get(db, t["id"])
                if result["can_manage_access"]:
                    result["grants"] = access_demo.grants(db, t["id"])
                for name, query in [
                    ("events", "day,start,id"),
                    ("changes", "id DESC"),
                    ("destinations", "position,id"),
                    ("hotel_stays", "checkin_day,checkin_time,id"),
                ]:
                    filter_deleted = (
                        " AND deleted_at IS NULL"
                        if name in {"events", "hotel_stays"}
                        else ""
                    )
                    result[name] = [
                        dict(r)
                        for r in db.execute(
                            f"SELECT * FROM {name} WHERE trip_id=?{filter_deleted} ORDER BY {query}",
                            (t["id"],),
                        )
                    ]
                cursor = access_demo.reviewed_through(db, t["id"], user)
                for change in result["changes"]:
                    change["unreviewed"] = (
                        change["id"] > cursor
                        and change["kind"] != "notes"
                        and not access_demo.own_change(change, user)
                    )
                result["deleted_events"] = [
                    dict(r)
                    for r in db.execute(
                        "SELECT id,title,day,deleted_at,reservation_id FROM events WHERE trip_id=? AND deleted_at IS NOT NULL ORDER BY deleted_at DESC,id",
                        (t["id"],),
                    )
                ]
                result["documents"] = intake.list_docs(db, t["id"])
                agenda = doc_reader.results(db, t["id"])
                for doc in result["documents"]:
                    doc["agenda"] = agenda.get(doc["id"])
                return self.send(200, result)
        files = {
            "/": ("index.html", "text/html; charset=utf-8"),
            "/style.css": ("style.css", "text/css"),
            "/app.js": ("app.js", "application/javascript"),
        }
        if path in files:
            f, mime = files[path]
            return self.send(200, (STATIC / f).read_bytes(), mime)
        self.send(404, {"error": "Not found"})

    def do_POST(self):
        try:
            path = urlsplit(self.path).path
            size = int(self.headers.get("Content-Length", "0"))
            limit = 65536
            if re.fullmatch(r"/api/trips/\d+/documents", path):
                limit = 7 * 1024 * 1024
            elif re.fullmatch(r"/api/trips/\d+/notes", path):
                limit = trip_notes.MAX_REQUEST
            if (
                not 0 < size <= limit
                or self.headers.get("Content-Type", "").split(";")[0]
                != "application/json"
            ):
                return self.send(400, {"error": "JSON body required"})
            p = json.loads(self.rfile.read(size))
            if not isinstance(p, dict):
                raise ValueError("Object required")
            path = urlsplit(self.path).path
            with connect() as db:
                if path == "/api/demo-session":
                    token, user = access_demo.login(db, p.get("email"))
                    return self.send(
                        200,
                        {"user": user},
                        cookie="hoku_session="
                        + token
                        + "; HttpOnly; SameSite=Strict; Path=/; Max-Age="
                        + str(access_demo.SESSION_DAYS * 86400),
                    )
                user = access_demo.current(db, self.headers)
                if not user:
                    return self.send(401, {"error": "Sign in required"})
                if path == "/api/account/delegates":
                    real = access_demo.signed_in(db, self.headers)
                    access_demo.set_delegate(db, real, p)
                    db.commit()
                    return self.send(
                        200, {"delegates": access_demo.delegates(db, real["email"])}
                    )
                if path == "/api/account/act-as":
                    access_demo.act_as(db, self.headers, p.get("email"))
                    return self.send(200, {"ok": True})
                if path in ("/api/admin/ai", "/api/admin/ai/models"):
                    if user["role"] != "admin":
                        return self.send(403, {"error": "Administrator required"})
                    if path == "/api/admin/ai":
                        cfg = ai.save(db, p)
                        db.commit()
                        return self.send(200, ai_settings(cfg))
                    # Check a connection with unsaved settings (falls back to saved key).
                    saved = ai.config(db)
                    trial = {**saved, **p}
                    if not trial.get("api_key"):
                        trial["api_key"] = saved["api_key"]
                    trial.pop("clear_api_key", None)
                    try:
                        trial = ai.validate(trial)
                        models = ai.list_models(trial, fresh=True)
                    except ValueError as exc:
                        return self.send(200, {"ok": False, "error": str(exc)})
                    return self.send(
                        200, {"ok": True, "models": models, "plan": ai.plan(trial)}
                    )
                if path == "/api/admin/flight-data":
                    if user["role"] != "admin":
                        return self.send(403, {"error": "Administrator required"})
                    cfg = flight_data.save(db, p)
                    db.commit()
                    return self.send(200, flight_data.public(cfg))
                if path == "/api/admin/users":
                    if user["role"] != "admin":
                        return self.send(403, {"error": "Administrator required"})
                    access_demo.manage_user(db, user, p)
                    db.commit()
                    return self.send(200, {"ok": True})
                access_demo.attribute_changes(db, user)
                match = re.match(r"^/api/trips/(\d+)(?:/|$)", path)
                if match:
                    tid = int(match[1])
                    rights = access_demo.rights(db, tid, user)
                    if not rights:
                        return self.send(404, {"error": "Trip not found"})
                    if path == f"/api/trips/{tid}/assistant":
                        full_trip = db.execute(
                            "SELECT * FROM trips WHERE id=? AND deleted_at IS NULL",
                            (tid,),
                        ).fetchone()
                        if not full_trip:
                            return self.send(404, {"error": "Trip not found"})
                        return self.send(
                            200,
                            assistant.ask(
                                db,
                                full_trip,
                                p.get("question"),
                                p.get("history"),
                                access_demo.attendees(db, tid),
                                ai.config(db),
                            ),
                        )
                    if path == f"/api/trips/{tid}/acknowledge":
                        access_demo.acknowledge(db, tid, user, p.get("through"))
                        db.commit()
                        return self.send(200, {"ok": True})
                    if path == f"/api/trips/{tid}/access":
                        if rights not in access_demo.FULL_ACCESS:
                            return self.send(
                                403,
                                {
                                    "error": "Only the trip owner or an administrator can change access"
                                },
                            )
                        access_demo.grant(
                            db,
                            tid,
                            user,
                            p.get("email"),
                            p.get("permission"),
                            p.get("attendee", False),
                        )
                        db.commit()
                        return self.send(200, {"ok": True})
                    # Anyone on the trip may check a flight's live status.
                    if rights == "read" and path != f"/api/trips/{tid}/flight-status":
                        return self.send(403, {"error": "Read-only access"})
                if path == "/api/address-search":
                    return self.send(
                        200,
                        {
                            "matches": address_search.search(
                                p.get("query"), p.get("city")
                            )
                        },
                    )
                if path == "/api/location-reference":
                    return self.send(
                        200,
                        {
                            "matches": location_reference.search(
                                p.get("kind"), p.get("query")
                            ),
                            "source": location_reference.source_status(p.get("kind")),
                        },
                    )
                if path == "/api/trips":
                    title = clean(p["title"])
                    destinations = p.get("destinations")
                    if destinations is not None:
                        if (
                            not isinstance(destinations, list)
                            or not 1 <= len(destinations) <= 30
                        ):
                            raise ValueError("Add between one and 30 destinations")
                        dest = " · ".join(
                            itinerary.destination_data(d)[0] for d in destinations
                        )
                    else:
                        dest = clean(p["destination"])
                    begin, end = date(p["start_date"]), date(p["end_date"])
                    state = p.get("state", "Proposed")
                    if not title or not dest or end < begin or state not in STATES:
                        raise ValueError("Invalid trip dates, title or status")
                    tid = db.execute(
                        "INSERT INTO trips(title,destination,start_date,end_date,state,description) VALUES(?,?,?,?,?,?)",
                        (
                            title,
                            dest,
                            begin,
                            end,
                            state,
                            clean(p.get("description", ""), 2000),
                        ),
                    ).lastrowid
                    access_demo.assign(db, tid, user, p.get("owner_email"))
                    if destinations:
                        for d in destinations:
                            itinerary.add_destination(db, tid, d)
                        db.execute(
                            "UPDATE trips SET destination=? WHERE id=?",
                            (itinerary.summary_destinations(db, tid), tid),
                        )
                    db.commit()
                    return self.send(201, {"id": tid})
                parts = path.strip("/").split("/")
                if (
                    len(parts) == 6
                    and parts[:2] == ["api", "trips"]
                    and parts[2].isdigit()
                    and parts[3] == "documents"
                    and parts[4].isdigit()
                ):
                    tid, did = int(parts[2]), int(parts[4])
                    trip = db.execute(
                        "SELECT deleted_at FROM trips WHERE id=?", (tid,)
                    ).fetchone()
                    if not trip or trip["deleted_at"]:
                        return self.send(404, {"error": "Trip not found"})
                    if parts[5] in {"remove", "restore"}:
                        intake.document_lifecycle(db, tid, did, parts[5])
                        db.commit()
                        return self.send(200, {"ok": True})
                    if parts[5] == "rescan":
                        intake.get_doc(db, tid, did)
                        db.execute(
                            "UPDATE documents SET status='Processing',error='' WHERE id=? AND trip_id=?",
                            (did, tid),
                        )
                        db.commit()
                        doc_worker.enqueue(did)
                        return self.send(200, {"ok": True})
                    if parts[5] == "undo-agenda":
                        full_trip = db.execute(
                            "SELECT * FROM trips WHERE id=?", (tid,)
                        ).fetchone()
                        removed = doc_reader.undo(db, full_trip, did)
                        db.commit()
                        return self.send(200, {"removed": removed})
                if (
                    len(parts) == 4
                    and parts[:2] == ["api", "trips"]
                    and parts[2].isdigit()
                ):
                    tid = int(parts[2])
                    trip = db.execute(
                        "SELECT * FROM trips WHERE id=?", (tid,)
                    ).fetchone()
                    if not trip:
                        return self.send(404, {"error": "Trip not found"})
                    if parts[3] == "lifecycle":
                        if (
                            p.get("action") == "purge"
                            and access_demo.rights(db, tid, user)
                            not in access_demo.FULL_ACCESS
                        ):
                            return self.send(
                                403,
                                {
                                    "error": "Only the owner or an administrator can permanently delete a trip"
                                },
                            )
                        change_trip_lifecycle(db, trip, p)
                        db.commit()
                        return self.send(200, {"ok": True})
                    if trip["deleted_at"]:
                        return self.send(
                            409, {"error": "Restore the trip before editing it"}
                        )
                    if parts[3] == "notes":
                        # Notes save by themselves, so make sure the browser wasn't
                        # switched to someone else (in another tab) since.
                        if p.get("person") not in (None, access_demo.person(user)):
                            return self.send(
                                403,
                                {
                                    "error": "This browser is now signed in as someone else. Reload the page."
                                },
                            )
                        saved, notes = trip_notes.save(
                            db, tid, user, p.get("text"), p.get("revision")
                        )
                        db.commit()
                        if saved:
                            return self.send(200, {"revision": notes["revision"]})
                        return self.send(
                            409,
                            {
                                "error": "Someone else changed the trip notes",
                                "notes": notes,
                            },
                        )
                    if parts[3] == "edit":
                        edit_trip(db, trip, p)
                        db.commit()
                        return self.send(200, {"ok": True})
                    if parts[3] == "documents":
                        did, duplicate = intake.upload(db, tid, p)
                        if not duplicate:
                            db.execute(
                                "UPDATE documents SET uploaded_by=? WHERE id=?",
                                (user["email"], did),
                            )
                        db.commit()
                        if not duplicate:
                            doc_worker.enqueue(did)
                        return self.send(
                            200 if duplicate else 201,
                            {"id": did, "duplicate": duplicate},
                        )
                    if parts[3] == "destinations":
                        if (
                            db.execute(
                                "SELECT COUNT(*) FROM destinations WHERE trip_id=?",
                                (tid,),
                            ).fetchone()[0]
                            >= 30
                        ):
                            raise ValueError("Maximum of 30 destinations")
                        did = itinerary.add_destination(db, tid, p)
                        db.execute(
                            "UPDATE trips SET destination=? WHERE id=?",
                            (itinerary.summary_destinations(db, tid), tid),
                        )
                        db.commit()
                        return self.send(201, {"id": did})
                    if parts[3] == "flight-lookup":
                        return self.send(
                            200,
                            {
                                "flights": flight_data.lookup(
                                    flight_data.config(db),
                                    p.get("carrier"),
                                    p.get("flight_number"),
                                    p.get("day"),
                                )
                            },
                        )
                    if parts[3] == "flights":
                        eid = flight_data.add(
                            db,
                            trip,
                            p.get("flight") or {},
                            itinerary.text(p.get("confirmation_number") or "", 80),
                            TYPES,
                        )
                        db.commit()
                        return self.send(201, {"id": eid})
                    if parts[3] == "flight-status":
                        event = db.execute(
                            "SELECT * FROM events WHERE id=? AND trip_id=? AND deleted_at IS NULL AND kind='Flight'",
                            (p.get("id"), tid),
                        ).fetchone()
                        if not event:
                            return self.send(404, {"error": "Flight not found"})
                        live = flight_data.status(flight_data.config(db), dict(event))
                        return self.send(
                            200,
                            {
                                "available": live is not None,
                                "flight": live or None,
                            },
                        )
                    if parts[3] == "hotel-stays":
                        sid = itinerary.save_stay(db, trip, p)
                        db.commit()
                        return self.send(201, {"id": sid})
                    if parts[3] == "event-action":
                        itinerary.event_action(db, trip, p)
                        db.commit()
                        return self.send(200, {"ok": True})
                    if parts[3] in {"events", "events-preview"}:
                        before = (
                            db.execute(
                                "SELECT * FROM events WHERE id=? AND trip_id=? AND deleted_at IS NULL",
                                (p["id"], tid),
                            ).fetchone()
                            if p.get("id")
                            else None
                        )
                        if p.get("id") and not before:
                            return self.send(404, {"error": "Event not found"})
                        if before and before["reservation_id"]:
                            raise ValueError(
                                "Edit linked check-in/out through the hotel stay"
                            )
                        # Old clients may omit new fields; preserve previously explicit information.
                        if before:
                            p = {**dict(before), **p}
                        event = itinerary.normalize_event(db, trip, p, TYPES)
                        if parts[3] == "events-preview":
                            return self.send(200, {"event": event})
                        itinerary.write_event(
                            db, tid, event, before["id"] if before else None
                        )
                        fields = (
                            itinerary.changed_fields(before, event) if before else []
                        )
                        if not before or fields:
                            detail = (
                                f"Updated: {event['title']} — " + ", ".join(fields)
                                if before
                                else f"Added: {event['title']}"
                            )
                            db.execute(
                                "INSERT INTO changes(trip_id,detail) VALUES(?,?)",
                                (tid, detail),
                            )
                        db.commit()
                        return self.send(201, {"ok": True})
            self.send(404, {"error": "Not found"})
        except (ValueError, KeyError, TypeError, sqlite3.Error) as e:
            self.send(
                400,
                {"error": str(e) if isinstance(e, ValueError) else "Invalid request"},
            )


if __name__ == "__main__":
    init()
    doc_worker.start(connect, TYPES)
    port = int(env("PORT", "8790"))
    print(f"Hoku: http://127.0.0.1:{port}", flush=True)
    RetentionServer(("127.0.0.1", port), Handler).serve_forever()
