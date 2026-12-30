"""Local, provider-independent itinerary model. UTC is derived only from explicit zones."""

from datetime import datetime, timedelta, timezone
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError, available_timezones

EVENT_EXTRA = {
    "deleted_at": "TEXT",
    "end_day": "TEXT NOT NULL DEFAULT ''",
    "start_zone": "TEXT NOT NULL DEFAULT ''",
    "end_zone": "TEXT NOT NULL DEFAULT ''",
    "start_fold": "INTEGER",
    "end_fold": "INTEGER",
    "start_utc": "TEXT",
    "end_utc": "TEXT",
    "origin_id": "INTEGER REFERENCES destinations(id)",
    "destination_id": "INTEGER REFERENCES destinations(id)",
    "reservation_id": "INTEGER REFERENCES hotel_stays(id)",
    "reservation_role": "TEXT NOT NULL DEFAULT ''",
    "carrier": "TEXT NOT NULL DEFAULT ''",
    "flight_number": "TEXT NOT NULL DEFAULT ''",
    "departure_airport": "TEXT NOT NULL DEFAULT ''",
    "arrival_airport": "TEXT NOT NULL DEFAULT ''",
    "departure_terminal": "TEXT NOT NULL DEFAULT ''",
    "arrival_terminal": "TEXT NOT NULL DEFAULT ''",
    "departure_gate": "TEXT NOT NULL DEFAULT ''",
    "arrival_gate": "TEXT NOT NULL DEFAULT ''",
    # A Note that stands in for a document still to be added (e.g. a facility map).
    "needs_file": "INTEGER NOT NULL DEFAULT 0",
}


def migrate(db):
    db.executescript(
        """CREATE TABLE IF NOT EXISTS destinations(
      id INTEGER PRIMARY KEY, trip_id INTEGER NOT NULL REFERENCES trips(id), name TEXT NOT NULL,
      zone TEXT NOT NULL, position INTEGER NOT NULL, UNIQUE(trip_id,name,zone));
    CREATE TABLE IF NOT EXISTS hotel_stays(
      id INTEGER PRIMARY KEY, trip_id INTEGER NOT NULL REFERENCES trips(id), destination_id INTEGER NOT NULL REFERENCES destinations(id),
      title TEXT NOT NULL, location TEXT NOT NULL DEFAULT '', confirmation_number TEXT NOT NULL DEFAULT '',
      checkin_day TEXT NOT NULL, checkin_time TEXT NOT NULL, checkout_day TEXT NOT NULL, checkout_time TEXT NOT NULL,
      checkin_fold INTEGER, checkout_fold INTEGER, status TEXT NOT NULL, notes TEXT NOT NULL DEFAULT '');"""
    )
    names = {r["name"] for r in db.execute("PRAGMA table_info(events)")}
    for name, definition in EVENT_EXTRA.items():
        if name not in names:
            db.execute(f"ALTER TABLE events ADD COLUMN {name} {definition}")
    if "deleted_at" not in {
        r["name"] for r in db.execute("PRAGMA table_info(hotel_stays)")
    }:
        db.execute("ALTER TABLE hotel_stays ADD COLUMN deleted_at TEXT")


def event_action(db, trip, p):
    tid = trip["id"]
    row = db.execute(
        "SELECT * FROM events WHERE id=? AND trip_id=?", (p.get("id"), tid)
    ).fetchone()
    if not row:
        raise ValueError("Agenda item not found")
    action = p.get("action")
    sid = row["reservation_id"]
    where = "trip_id=? AND " + ("reservation_id=?" if sid else "id=?")
    params = (tid, sid or row["id"])
    if action == "status":
        status = p.get("status")
        if row["deleted_at"] or status not in {"Tentative", "Confirmed", "Cancelled"}:
            raise ValueError("Invalid agenda status")
        db.execute("UPDATE events SET status=? WHERE " + where, (status, *params))
        if sid:
            db.execute(
                "UPDATE hotel_stays SET status=? WHERE id=? AND trip_id=?",
                (status, sid, tid),
            )
        return
    elif action == "delete":
        # An event deletion does not also authorize deletion of its attachments.
        db.execute(
            "UPDATE documents SET event_id=NULL,purpose='trip' WHERE trip_id=? AND event_id IN (SELECT id FROM events WHERE "
            + where
            + ")",
            (tid, *params),
        )
        db.execute("DELETE FROM events WHERE " + where, params)
        if sid:
            db.execute("DELETE FROM hotel_stays WHERE id=? AND trip_id=?", (sid, tid))
        detail = "Agenda item permanently deleted: " + row["title"]
    elif action == "restore":
        for e in db.execute("SELECT day,end_day FROM events WHERE " + where, params):
            if (
                not trip["start_date"] <= e["day"] <= trip["end_date"]
                or not trip["start_date"]
                <= (e["end_day"] or e["day"])
                <= trip["end_date"]
            ):
                raise ValueError("Extend trip dates before restoring this item.")
        db.execute("UPDATE events SET deleted_at=NULL WHERE " + where, params)
        if sid:
            db.execute(
                "UPDATE hotel_stays SET deleted_at=NULL WHERE id=? AND trip_id=?",
                (sid, tid),
            )
        detail = "Agenda item restored: " + row["title"]
    else:
        raise ValueError("Invalid agenda action")
    db.execute("INSERT INTO changes(trip_id,detail) VALUES(?,?)", (tid, detail))


def text(value, limit=500):
    if not isinstance(value, str) or len(value) > limit:
        raise ValueError("Invalid text field")
    return value.strip()


def local_date(value):
    return datetime.strptime(value, "%Y-%m-%d").date().isoformat()


def local_clock(value):
    return datetime.strptime(value, "%H:%M").strftime("%H:%M")


def zone(value):
    name = text(value, 120)
    try:
        ZoneInfo(name)
    except (ZoneInfoNotFoundError, ValueError):
        raise ValueError(
            "Choose a valid IANA time zone, such as UTC or America/Denver"
        ) from None
    return name


def zones():
    return sorted(available_timezones() | {"UTC"})


def fold_value(value):
    if value in ("", None):
        return None
    if value in (0, "0"):
        return 0
    if value in (1, "1"):
        return 1
    raise ValueError("Invalid repeated-hour selection")


def local_to_utc(day, clock, zone_name, fold=None):
    """Reject nonexistent or ambiguous wall times rather than guessing during DST transitions."""
    naive = datetime.fromisoformat(f"{local_date(day)}T{local_clock(clock)}")
    tz = ZoneInfo(zone(zone_name))
    candidates = {}
    for f in (0, 1):
        aware = naive.replace(tzinfo=tz, fold=f)
        utc = aware.astimezone(timezone.utc)
        if utc.astimezone(tz).replace(tzinfo=None) == naive:
            candidates[f] = utc
    if not candidates:
        raise ValueError("Local time does not exist because of a time-zone transition")
    if len(set(candidates.values())) > 1 and fold is None:
        raise ValueError("Local time repeats; choose first or second occurrence")
    if fold is not None and fold not in candidates:
        raise ValueError("Invalid local-time occurrence")
    return candidates[fold] if fold is not None else next(iter(candidates.values()))


def destination_data(value):
    if not isinstance(value, dict):
        raise ValueError("Invalid destination")
    name = text(value.get("name", ""), 160)
    if not name:
        raise ValueError("Destination name required")
    return name, zone(value.get("zone", ""))


def add_destination(db, tid, value):
    name, tz = destination_data(value)
    existing = db.execute(
        "SELECT id FROM destinations WHERE trip_id=? AND name=? AND zone=?",
        (tid, name, tz),
    ).fetchone()
    if existing:
        return existing["id"]
    position = db.execute(
        "SELECT COALESCE(MAX(position),0)+1 FROM destinations WHERE trip_id=?", (tid,)
    ).fetchone()[0]
    return db.execute(
        "INSERT INTO destinations(trip_id,name,zone,position) VALUES(?,?,?,?)",
        (tid, name, tz, position),
    ).lastrowid


def destination_for(db, tid, value):
    if value in ("", None):
        return None
    if isinstance(value, bool) or not str(value).isdigit():
        raise ValueError("Invalid destination")
    row = db.execute(
        "SELECT * FROM destinations WHERE id=? AND trip_id=?", (int(value), tid)
    ).fetchone()
    if not row:
        raise ValueError("Destination belongs to another trip or was not found")
    return row


def city_at(db, tid, day, time="00:00"):
    """The trip destination you're in at a local date and time, from the itinerary.

    A hotel stay covering that time, else the arrival city of the last trip
    between cities before it, else the departure city of the next one. Mirrors
    cityAt() in static/app.js. Returns a destination row or None.
    """
    rows = db.execute(
        "SELECT * FROM destinations WHERE trip_id=? ORDER BY position,id", (tid,)
    ).fetchall()
    if len(rows) <= 1:
        return rows[0] if rows else None
    by_id = {r["id"]: r for r in rows}
    moment = f"{day}T{time}"
    stays = {
        r["destination_id"]
        for r in db.execute(
            "SELECT destination_id FROM hotel_stays WHERE trip_id=? AND deleted_at IS NULL AND status!='Cancelled' AND destination_id IS NOT NULL AND checkin_day||'T'||checkin_time<=? AND ?<checkout_day||'T'||checkout_time",
            (tid, moment, moment),
        )
    }
    if len(stays) == 1:
        return by_id.get(stays.pop())
    legs = db.execute(
        "SELECT origin_id,destination_id,day||'T'||start AS leaves,COALESCE(end_day,day)||'T'||end AS arrives FROM events WHERE trip_id=? AND deleted_at IS NULL AND status!='Cancelled' AND kind IN ('Flight','Transportation','Transit') AND origin_id IS NOT NULL AND destination_id IS NOT NULL AND origin_id!=destination_id",
        (tid,),
    ).fetchall()
    before = [l for l in legs if l["arrives"] <= moment]
    if before:
        return by_id.get(max(before, key=lambda l: l["arrives"])["destination_id"])
    after = [l for l in legs if l["leaves"] >= moment]
    if after:
        return by_id.get(min(after, key=lambda l: l["leaves"])["origin_id"])
    return None


def summary_destinations(db, tid):
    return " · ".join(
        r["name"]
        for r in db.execute(
            "SELECT name FROM destinations WHERE trip_id=? ORDER BY position,id", (tid,)
        )
    )


def real_stops(db, trip):
    """The cities a trip is really about, for its heading and dashboard card.

    Leaves out home (where the first trip between cities starts and the last one
    ends, unless there's a hotel there) and connections (cities left within a day
    of arriving, with no hotel and nothing else on the agenda). Worked out when
    read, so it follows the agenda. Falls back to the trip's stored cities.
    """
    tid = trip["id"]
    cities = db.execute(
        "SELECT id,name FROM destinations WHERE trip_id=? ORDER BY position,id", (tid,)
    ).fetchall()
    hotels = {
        r[0]
        for r in db.execute(
            "SELECT destination_id FROM hotel_stays WHERE trip_id=? AND deleted_at IS NULL AND status!='Cancelled'",
            (tid,),
        )
    }
    busy, legs = set(hotels), []
    for e in db.execute(
        """SELECT kind,origin_id,destination_id,day||'T'||start AS leaves,
        COALESCE(NULLIF(end_day,''),day)||'T'||end AS arrives FROM events
        WHERE trip_id=? AND deleted_at IS NULL AND status!='Cancelled'
        ORDER BY COALESCE(start_utc,day||'T'||start),id""",
        (tid,),
    ):
        if e["kind"] not in ("Flight", "Transportation", "Transit"):
            busy.add(e["destination_id"] or e["origin_id"])
        elif (
            e["origin_id"]
            and e["destination_id"]
            and e["origin_id"] != e["destination_id"]
        ):
            legs.append(e)
    skip = set()
    if legs:
        home = legs[0]["origin_id"]
        if home not in hotels and (
            home == legs[-1]["destination_id"] or home not in busy
        ):
            skip.add(home)
        passed, stayed = set(), {legs[-1]["destination_id"]}
        for arrival, departure in zip(legs, legs[1:]):
            # Both times are local to the same city.
            wait = datetime.fromisoformat(departure["leaves"]) - datetime.fromisoformat(
                arrival["arrives"]
            )
            city = arrival["destination_id"]
            (passed if wait < timedelta(days=1) else stayed).add(city)
        skip |= passed - stayed - busy
    names = [c["name"] for c in cities if c["id"] not in skip]
    return " · ".join(names) or trip["destination"]


def normalize_event(db, trip, p, types):
    title, kind = text(p["title"]), p["kind"]
    day, end_day = local_date(p["day"]), local_date(p.get("end_day") or p["day"])
    start, end = local_clock(p["start"]), local_clock(p["end"])
    # A Note marks a moment ("Change clothes"): it has no duration.
    if kind == "Note":
        end, end_day = start, day
    status = p.get("status", "Confirmed")
    if (
        not title
        or kind not in types
        or status not in {"Tentative", "Confirmed", "Cancelled"}
    ):
        raise ValueError("Invalid agenda details")
    if not all(trip["start_date"] <= d <= trip["end_date"] for d in (day, end_day)):
        raise ValueError("Both local dates must be within the trip date range")
    origin = destination_for(db, trip["id"], p.get("origin_id"))
    destination = destination_for(db, trip["id"], p.get("destination_id"))
    if origin and not destination and kind != "Flight":
        destination = origin
    # A structured flight needs both city references, but legacy trips may enter explicit zones.
    if kind == "Flight" and (origin or destination) and not (origin and destination):
        raise ValueError("Choose both departure and arrival cities")
    sz = origin["zone"] if origin else text(p.get("start_zone", ""), 120)
    ez = destination["zone"] if destination else text(p.get("end_zone", ""), 120)
    if sz and not ez and kind != "Flight":
        ez = sz
    if (
        not p.get("id")
        and db.execute(
            "SELECT 1 FROM destinations WHERE trip_id=? LIMIT 1", (trip["id"],)
        ).fetchone()
    ):
        if not sz or not ez:
            raise ValueError(
                "Choose the departure and arrival cities"
                if kind in {"Flight", "Transportation", "Transit"}
                else "Choose the city for this item so its time zone is known"
            )
        if kind == "Flight" and not (origin and destination):
            raise ValueError("Choose departure and arrival cities for the flight")
    sf, ef = fold_value(p.get("start_fold")), fold_value(p.get("end_fold"))
    su = eu = None
    if sz or ez:
        if not sz or not ez:
            raise ValueError("Both time zones are required")
        su = local_to_utc(day, start, sz, sf)
        eu = local_to_utc(end_day, end, ez, ef)
        if eu < su or (eu == su and kind != "Note"):
            raise ValueError(
                "Arrival/end must occur after departure/start in absolute time"
            )
    elif end_day != day or end < start or (end == start and kind != "Note"):
        raise ValueError(
            "Cross-date or earlier local arrival requires explicit departure and arrival time zones"
        )
    return dict(
        title=title,
        kind=kind,
        day=day,
        start=start,
        end=end,
        location=text(p.get("location", "")),
        notes=text(p.get("notes", ""), 2000),
        status=status,
        confirmation_number=text(p.get("confirmation_number", ""), 120),
        end_day=end_day,
        start_zone=sz,
        end_zone=ez,
        start_fold=sf,
        end_fold=ef,
        start_utc=su.isoformat() if su else None,
        end_utc=eu.isoformat() if eu else None,
        origin_id=origin["id"] if origin else None,
        destination_id=destination["id"] if destination else None,
        carrier=text(p.get("carrier", ""), 120),
        flight_number=text(p.get("flight_number", ""), 80),
        departure_airport=text(p.get("departure_airport", ""), 120),
        arrival_airport=text(p.get("arrival_airport", ""), 120),
        departure_terminal=text(p.get("departure_terminal", ""), 80),
        arrival_terminal=text(p.get("arrival_terminal", ""), 80),
        departure_gate=text(p.get("departure_gate", ""), 80),
        arrival_gate=text(p.get("arrival_gate", ""), 80),
        needs_file=(
            1 if kind == "Note" and p.get("needs_file") in (1, "1", True, "on") else 0
        ),
    )


def changed_fields(before, after):
    labels = {
        "day": "date",
        "end_day": "end date",
        "start": "start time",
        "end": "end time",
        "start_zone": "time zone",
        "end_zone": "time zone",
        "start_fold": "time zone",
        "end_fold": "time zone",
        "needs_file": "file needed",
        "origin_id": "origin",
        "destination_id": "destination",
        "location": "location",
        "checkin_day": "check-in date",
        "checkin_time": "check-in time",
        "checkout_day": "check-out date",
        "checkout_time": "check-out time",
    }
    return list(
        dict.fromkeys(
            labels.get(key, key.replace("_", " "))
            for key, value in after.items()
            if key not in {"start_utc", "end_utc"} and before[key] != value
        )
    )


def write_event(db, tid, event, event_id=None):
    keys = list(event)
    if event_id is not None:
        return db.execute(
            "UPDATE events SET "
            + ",".join(f"{k}=?" for k in keys)
            + " WHERE id=? AND trip_id=?",
            (*event.values(), event_id, tid),
        ).rowcount
    return db.execute(
        "INSERT INTO events(trip_id,"
        + ",".join(keys)
        + ") VALUES("
        + ",".join("?" for _ in range(len(keys) + 1))
        + ")",
        (tid, *event.values()),
    ).lastrowid


def save_stay(db, trip, p):
    tid = trip["id"]
    dest = destination_for(db, tid, p.get("destination_id"))
    if not dest:
        raise ValueError("Choose the hotel city")
    title = text(p.get("title", ""))
    status = p.get("status", "Confirmed")
    if not title or status not in {"Tentative", "Confirmed", "Cancelled"}:
        raise ValueError("Hotel name and valid status required")
    ci, co = local_date(p["checkin_day"]), local_date(p["checkout_day"])
    cit, cot = local_clock(p["checkin_time"]), local_clock(p["checkout_time"])
    cf, of = fold_value(p.get("checkin_fold")), fold_value(p.get("checkout_fold"))
    if not all(trip["start_date"] <= d <= trip["end_date"] for d in (ci, co)):
        raise ValueError("Check-in and check-out must be within trip dates")
    a = local_to_utc(ci, cit, dest["zone"], cf)
    b = local_to_utc(co, cot, dest["zone"], of)
    if b <= a:
        raise ValueError("Check-out must follow check-in")
    values = dict(
        destination_id=dest["id"],
        title=title,
        location=text(p.get("location", "")),
        confirmation_number=text(p.get("confirmation_number", ""), 120),
        checkin_day=ci,
        checkin_time=cit,
        checkout_day=co,
        checkout_time=cot,
        checkin_fold=cf,
        checkout_fold=of,
        status=status,
        notes=text(p.get("notes", ""), 2000),
    )
    sid = p.get("id")
    before = (
        db.execute(
            "SELECT * FROM hotel_stays WHERE id=? AND trip_id=? AND deleted_at IS NULL",
            (sid, tid),
        ).fetchone()
        if sid
        else None
    )
    if sid:
        if not db.execute(
            "UPDATE hotel_stays SET "
            + ",".join(k + "=?" for k in values)
            + " WHERE id=? AND trip_id=? AND deleted_at IS NULL",
            (*values.values(), sid, tid),
        ).rowcount:
            raise ValueError("Hotel stay not found")
    else:
        sid = db.execute(
            "INSERT INTO hotel_stays(trip_id,"
            + ",".join(values)
            + ") VALUES("
            + ",".join("?" for _ in range(len(values) + 1))
            + ")",
            (tid, *values.values()),
        ).lastrowid
    for role, localday, localtime, f, instant in [
        ("checkin", ci, cit, cf, a),
        ("checkout", co, cot, of, b),
    ]:
        # A check-in/out is a 15-minute agenda marker, not an occupied multi-night interval.
        end_instant = instant + timedelta(minutes=15)
        end_local = end_instant.astimezone(ZoneInfo(dest["zone"]))
        marker = dict(
            title=f"{title} — " + ("check-in" if role == "checkin" else "check-out"),
            kind="Lodging",
            day=localday,
            start=localtime,
            end=end_local.strftime("%H:%M"),
            end_day=end_local.date().isoformat(),
            location=values["location"],
            notes=values["notes"],
            status=status,
            confirmation_number=values["confirmation_number"],
            start_zone=dest["zone"],
            end_zone=dest["zone"],
            start_fold=f,
            end_fold=end_local.fold,
            start_utc=instant.isoformat(),
            end_utc=end_instant.isoformat(),
            origin_id=dest["id"],
            destination_id=dest["id"],
            reservation_id=sid,
            reservation_role=role,
            carrier="",
            flight_number="",
        )
        existing = db.execute(
            "SELECT id FROM events WHERE trip_id=? AND reservation_id=? AND reservation_role=?",
            (tid, sid, role),
        ).fetchone()
        write_event(db, tid, marker, existing["id"] if existing else None)
    fields = changed_fields(before, values) if before else []
    if not before or fields:
        detail = (
            f"Hotel stay updated: {title} — " + ", ".join(fields)
            if before
            else f"Hotel stay added: {title}"
        )
        db.execute("INSERT INTO changes(trip_id,detail) VALUES(?,?)", (tid, detail))
    return sid
