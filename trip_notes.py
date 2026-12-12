"""Trip notes: one shared plain-text page per trip.

Every save names the revision it started from. If the notes have changed since,
the save is refused and the current version is returned, so nobody's typing is
silently overwritten. The browser then combines the two or asks.
"""

MAX_LENGTH = 100_000
# Largest save request: every character written as a pair of \uXXXX escapes, plus
# room for the other fields.
MAX_REQUEST = 12 * MAX_LENGTH + 65_536
# Saves by the same person this close together make one change-history entry.
GROUP_MINUTES = 10


def migrate(db):
    """Additive, so it is safe on an existing database and to run again."""
    db.execute("""CREATE TABLE IF NOT EXISTS trip_notes(
        trip_id INTEGER PRIMARY KEY REFERENCES trips(id),
        body TEXT NOT NULL DEFAULT '',
        revision INTEGER NOT NULL DEFAULT 0)""")
    if "kind" not in {r["name"] for r in db.execute("PRAGMA table_info(changes)")}:
        db.execute("ALTER TABLE changes ADD COLUMN kind TEXT NOT NULL DEFAULT ''")


def get(db, tid):
    row = db.execute(
        "SELECT body,revision FROM trip_notes WHERE trip_id=?", (tid,)
    ).fetchone()
    return {
        "text": row["body"] if row else "",
        "revision": row["revision"] if row else 0,
    }


def _clean(text):
    if not isinstance(text, str):
        raise ValueError("Trip notes must be text")
    # Browsers use \n; half of a broken emoji can't be stored.
    text = text.replace("\r\n", "\n").replace("\r", "\n")
    text = text.encode("utf-16", "surrogatepass").decode("utf-16", "replace")
    if len(text) > MAX_LENGTH:
        raise ValueError(f"Trip notes can hold up to {MAX_LENGTH:,} characters")
    return text


def save(db, tid, user, text, revision):
    """Save the notes. Returns (saved, the notes as they now are).

    saved is False when the notes changed after `revision`.
    """
    text = _clean(text)
    if type(revision) is not int or revision < 0:
        raise ValueError("Reload the trip before saving its notes")
    # The write locks the database, so the check and the save are one step.
    db.execute("INSERT OR IGNORE INTO trip_notes(trip_id) VALUES(?)", (tid,))
    current = get(db, tid)
    if current["text"] == text:
        # Also covers a save repeated because its reply was lost.
        return True, current
    if not db.execute(
        "UPDATE trip_notes SET body=?,revision=revision+1 WHERE trip_id=? AND revision=?",
        (text, tid, revision),
    ).rowcount:
        return False, current
    _record(db, tid, user)
    return True, get(db, tid)


def _record(db, tid, user):
    """Note the edit (never the text) in the change history, one entry per burst."""
    delegate = (user.get("acting_by") or {}).get("email")
    # Only an entry with nothing but other notes edits after it, so the history
    # stays in time order.
    recent = db.execute(
        """SELECT id FROM changes WHERE trip_id=? AND kind='notes'
        AND actor_email IS ? AND actor_delegate IS ? AND created>=datetime('now',?)
        AND id>COALESCE((SELECT MAX(id) FROM changes WHERE trip_id=? AND kind<>'notes'),0)
        ORDER BY id DESC LIMIT 1""",
        (tid, user["email"], delegate, f"-{GROUP_MINUTES} minutes", tid),
    ).fetchone()
    if recent:
        db.execute(
            "UPDATE changes SET created=CURRENT_TIMESTAMP WHERE id=?", (recent["id"],)
        )
    else:
        db.execute(
            "INSERT INTO changes(trip_id,detail,kind,actor_email,actor_delegate) VALUES(?,'Trip notes edited','notes',?,?)",
            (tid, user["email"], delegate),
        )
