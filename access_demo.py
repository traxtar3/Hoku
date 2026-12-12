"""Accounts, sessions, trip ownership and sharing.

The cookie-based account chooser is a development stand-in until Cloudflare Access
identity is wired in.
"""

import hashlib
import secrets
import re
from http.cookies import SimpleCookie

EXTRA_DEMO_MEMBERS = (
    ("park@demo.now", "Jamie Park", "member"),
    ("ellis@demo.now", "Robin Ellis", "member"),
    ("rivera@demo.now", "Morgan Rivera", "member"),
    ("brooks@demo.now", "Avery Brooks", "member"),
    ("patel@demo.now", "Kai Patel", "member"),
    ("reed@demo.now", "Drew Reed", "member"),
    ("chen@demo.now", "Quinn Chen", "member"),
    ("bell@demo.now", "Sam Bell", "member"),
)
ACCOUNTS = (
    ("alex@example.invalid", "Alex Morgan", "member"),
    ("casey@example.invalid", "Casey Lee", "member"),
    ("jordan@example.invalid", "Jordan Example", "member"),
    ("admin@example.invalid", "Demo Administrator", "admin"),
) + EXTRA_DEMO_MEMBERS
# Sign-ins are kept in the database (by a hash of the token) so they survive a
# server restart and a phone reloading the page after switching apps.
SESSION_DAYS = 30


def migrate(db):
    db.executescript(
        """CREATE TABLE IF NOT EXISTS demo_users(email TEXT PRIMARY KEY COLLATE NOCASE,name TEXT NOT NULL,role TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS demo_trip_owners(trip_id INTEGER PRIMARY KEY REFERENCES trips(id),email TEXT NOT NULL REFERENCES demo_users(email));
    CREATE TABLE IF NOT EXISTS demo_trip_grants(trip_id INTEGER NOT NULL REFERENCES trips(id),email TEXT NOT NULL REFERENCES demo_users(email),permission TEXT NOT NULL CHECK(permission IN ('read','edit')),attendee INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(trip_id,email));
    CREATE TABLE IF NOT EXISTS demo_acknowledgments(trip_id INTEGER NOT NULL REFERENCES trips(id),email TEXT NOT NULL REFERENCES demo_users(email),change_id INTEGER NOT NULL REFERENCES changes(id),PRIMARY KEY(trip_id,email));"""
    )
    # Delegation: the delegate may act for the principal (everything except admin
    # powers), signed in as themselves.
    db.execute("""CREATE TABLE IF NOT EXISTS account_delegates(
        principal TEXT NOT NULL REFERENCES demo_users(email),
        delegate TEXT NOT NULL REFERENCES demo_users(email),
        created TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY(principal, delegate))""")
    if "actor_delegate" not in {
        r["name"] for r in db.execute("PRAGMA table_info(changes)")
    }:
        db.execute("ALTER TABLE changes ADD COLUMN actor_delegate TEXT")
    if "active" not in {r["name"] for r in db.execute("PRAGMA table_info(demo_users)")}:
        db.execute(
            "ALTER TABLE demo_users ADD COLUMN active INTEGER NOT NULL DEFAULT 1"
        )
    if not db.execute(
        "SELECT 1 FROM settings WHERE key='demo_accounts_seeded'"
    ).fetchone():
        db.executemany(
            "INSERT OR IGNORE INTO demo_users(email,name,role) VALUES(?,?,?)", ACCOUNTS
        )
        db.execute("INSERT INTO settings VALUES('demo_accounts_seeded','1')")
    db.execute("UPDATE demo_users SET role='member' WHERE role='coordinator'")
    db.execute("""CREATE TABLE IF NOT EXISTS demo_sessions(
        token_hash TEXT PRIMARY KEY,
        email TEXT NOT NULL,
        acting TEXT,
        created TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)""")
    db.execute(
        "DELETE FROM demo_sessions WHERE created < datetime('now', ?)",
        (f"-{SESSION_DAYS} days",),
    )


def account(db, email):
    if not isinstance(email, str):
        raise ValueError("Choose an account")
    row = db.execute(
        "SELECT * FROM demo_users WHERE email=?", (email.strip().lower(),)
    ).fetchone()
    if not row or not row["active"]:
        raise ValueError("Account unavailable")
    return dict(row)


def login(db, email):
    user = account(db, email)
    token = secrets.token_urlsafe(32)
    db.execute(
        "INSERT INTO demo_sessions(token_hash,email) VALUES(?,?)",
        (_hash(token), user["email"]),
    )
    return token, user


def _hash(token):
    return hashlib.sha256(token.encode()).hexdigest()


def _session(db, headers):
    """The stored session row for this request's cookie, if it is current."""
    cookie = SimpleCookie()
    try:
        cookie.load(headers.get("Cookie", ""))
    except Exception:
        return None
    token = cookie.get("hoku_session")
    if not token or not token.value:
        return None
    row = db.execute(
        "SELECT * FROM demo_sessions WHERE token_hash=? AND created >= datetime('now', ?)",
        (_hash(token.value), f"-{SESSION_DAYS} days"),
    ).fetchone()
    return dict(row) if row else None


def _set_acting(db, token_hash, email):
    db.execute(
        "UPDATE demo_sessions SET acting=? WHERE token_hash=?", (email, token_hash)
    )


def signed_in(db, headers):
    """The person who is actually signed in, ignoring any acting-for."""
    session = _session(db, headers)
    if not session:
        return None
    try:
        return account(db, session["email"])
    except ValueError:
        return None


def current(db, headers):
    """The effective user for this request.

    When a delegate is acting for someone, this is that person's account, with
    "acting_by" naming the delegate and administrator powers removed.
    """
    real = signed_in(db, headers)
    if not real:
        return None
    session = _session(db, headers)
    principal = session and session["acting"]
    if principal:
        if may_act(db, real["email"], principal):
            user = account(db, principal)
            user["role"] = "member"  # Admin powers are never delegated.
            user["acting_by"] = {"email": real["email"], "name": real["name"]}
            return user
        # Delegation was revoked or the account closed.
        _set_acting(db, session["token_hash"], None)
    return real


def may_act(db, delegate, principal):
    if not db.execute(
        "SELECT 1 FROM account_delegates WHERE delegate=? AND principal=?",
        (delegate, principal),
    ).fetchone():
        return False
    try:
        account(db, principal)
        return True
    except ValueError:
        return False


def delegates(db, email):
    """People who may act for this account."""
    return [
        dict(r)
        for r in db.execute(
            "SELECT u.email,u.name FROM account_delegates d JOIN demo_users u ON u.email=d.delegate WHERE d.principal=? ORDER BY u.name",
            (email,),
        )
    ]


def principals(db, email):
    """Active accounts this person may act for."""
    return [
        dict(r)
        for r in db.execute(
            "SELECT u.email,u.name FROM account_delegates d JOIN demo_users u ON u.email=d.principal WHERE d.delegate=? AND u.active=1 ORDER BY u.name",
            (email,),
        )
    ]


def set_delegate(db, principal, p):
    """Add or remove a delegate for the signed-in person's own account."""
    action, email = p.get("action"), p.get("email")
    if action not in {"add", "remove"} or not isinstance(email, str):
        raise ValueError("Invalid delegation request")
    email = email.strip().lower()
    if action == "remove":
        db.execute(
            "DELETE FROM account_delegates WHERE principal=? AND delegate=?",
            (principal["email"], email),
        )
        db.execute(
            "UPDATE demo_sessions SET acting=NULL WHERE acting=? AND email=?",
            (principal["email"], email),
        )
        return
    target = account(db, email)
    if target["email"] == principal["email"]:
        raise ValueError("You can't add yourself as a delegate")
    db.execute(
        "INSERT OR IGNORE INTO account_delegates(principal,delegate) VALUES(?,?)",
        (principal["email"], target["email"]),
    )


def act_as(db, headers, email):
    """Start acting for someone (email) or go back to your own account (None)."""
    session = _session(db, headers)
    real = signed_in(db, headers)
    if not session or not real:
        raise ValueError("Sign in required")
    if email in (None, "", real["email"]):
        _set_acting(db, session["token_hash"], None)
        return
    if not isinstance(email, str) or not may_act(
        db, real["email"], email.strip().lower()
    ):
        raise ValueError("You can't act for that account")
    _set_acting(db, session["token_hash"], email.strip().lower())


def users(db):
    return [
        dict(r)
        for r in db.execute("SELECT * FROM demo_users WHERE active=1 ORDER BY email")
    ]


def managed_users(db):
    return [dict(r) for r in db.execute("SELECT * FROM demo_users ORDER BY email")]


def manage_user(db, actor, p):
    if actor["role"] != "admin":
        raise ValueError("Administrator required")
    if not db.in_transaction:
        db.execute("BEGIN IMMEDIATE")
    if not db.execute(
        "SELECT 1 FROM demo_users WHERE email=? AND role='admin' AND active=1",
        (actor["email"],),
    ).fetchone():
        raise ValueError("Administrator required")
    email = p.get("email", "")
    if not isinstance(email, str):
        raise ValueError("Enter an email address")
    email = email.strip().lower()
    action = p.get("action")
    if action == "add":
        name = p.get("name", "")
        if not isinstance(name, str) or not name.strip() or len(name) > 100:
            raise ValueError("Enter a name up to 100 characters")
        if len(email) > 254 or not re.fullmatch(
            r"[a-z0-9._+\-]{1,64}@[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+",
            email,
        ):
            raise ValueError("Enter a valid email address")
        if db.execute("SELECT 1 FROM demo_users WHERE email=?", (email,)).fetchone():
            raise ValueError("Account already exists")
        db.execute(
            "INSERT INTO demo_users(email,name,role) VALUES(?,?,'member')",
            (email, name.strip()),
        )
        return
    row = db.execute("SELECT * FROM demo_users WHERE email=?", (email,)).fetchone()
    if action == "promote":
        changed = db.execute(
            """UPDATE demo_users SET role='admin' WHERE email=? AND active=1 AND role='member'
            AND EXISTS(SELECT 1 FROM demo_users WHERE email=? AND active=1 AND role='admin')""",
            (email, actor["email"]),
        )
        if changed.rowcount != 1:
            raise ValueError("Choose an active member account")
        return
    if action == "demote":
        if not row or row["role"] != "admin":
            raise ValueError("Choose an administrator account")
        # Check the active-administrator invariant in the same SQL statement as the role change.
        changed = db.execute(
            """UPDATE demo_users SET role='member' WHERE email=? AND role='admin'
            AND EXISTS(SELECT 1 FROM demo_users WHERE email=? AND active=1 AND role='admin')
            AND (active=0 OR (SELECT COUNT(*) FROM demo_users WHERE active=1 AND role='admin')>1)""",
            (email, actor["email"]),
        )
        if changed.rowcount != 1:
            raise ValueError("At least one active administrator must remain")
        return
    if not row or row["role"] == "admin":
        raise ValueError("Choose a member account")
    if action in ("inactivate", "activate"):
        db.execute(
            "UPDATE demo_users SET active=? WHERE email=?",
            (int(action == "activate"), email),
        )
    elif action == "remove":
        owned = db.execute(
            "SELECT trip_id FROM demo_trip_owners WHERE email=? ORDER BY trip_id",
            (email,),
        ).fetchall()
        for trip in owned:
            tid = trip["trip_id"]
            successor = db.execute(
                """SELECT u.email FROM demo_trip_grants g JOIN demo_users u ON u.email=g.email
                WHERE g.trip_id=? AND g.attendee=1 AND g.email<>? ORDER BY u.name COLLATE NOCASE,u.email COLLATE NOCASE LIMIT 1""",
                (tid, email),
            ).fetchone()
            if successor:
                target = successor["email"]
                db.execute(
                    "UPDATE demo_trip_owners SET email=? WHERE trip_id=?", (target, tid)
                )
                db.execute(
                    "DELETE FROM demo_trip_grants WHERE trip_id=? AND email=?",
                    (tid, target),
                )
                db.execute(
                    "UPDATE trips SET auto_archive_after_end=1 WHERE id=? AND deleted_at IS NULL",
                    (tid,),
                )
                detail = "Ownership transferred to an existing traveler after account removal"
            else:
                db.execute(
                    "UPDATE trips SET deleted_at=COALESCE(deleted_at,CURRENT_TIMESTAMP),purge_after=COALESCE(purge_after,datetime('now','+180 days')),auto_archive_after_end=0 WHERE id=?",
                    (tid,),
                )
                db.execute("DELETE FROM demo_trip_owners WHERE trip_id=?", (tid,))
                detail = "Sole-traveler trip archived after account removal"
            db.execute(
                "INSERT INTO changes(trip_id,detail,actor_email) VALUES(?,?,?)",
                (tid, detail, actor["email"]),
            )
        for trip in db.execute(
            "SELECT trip_id FROM demo_trip_grants WHERE email=? AND attendee=1",
            (email,),
        ).fetchall():
            db.execute(
                "INSERT INTO changes(trip_id,detail,actor_email) VALUES(?,?,?)",
                (
                    trip["trip_id"],
                    "Traveler removed after account removal",
                    actor["email"],
                ),
            )
        db.execute("DELETE FROM demo_trip_grants WHERE email=?", (email,))
        db.execute("DELETE FROM demo_acknowledgments WHERE email=?", (email,))
        if db.execute(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name='demo_delegations'"
        ).fetchone():
            db.execute(
                "DELETE FROM demo_delegations WHERE coordinator=? OR owner=?",
                (email, email),
            )
        db.execute("DELETE FROM demo_users WHERE email=?", (email,))
    else:
        raise ValueError("Unknown account action")
    if action != "activate":
        db.execute("DELETE FROM demo_sessions WHERE email=?", (email,))


def owner(db, tid):
    row = db.execute(
        "SELECT email FROM demo_trip_owners WHERE trip_id=?", (tid,)
    ).fetchone()
    return row["email"] if row else None


def rights(db, tid, user):
    """Return 'owner', 'admin', 'edit', 'read' or None for this user and trip.

    Administrators have full access to every trip, including ownerless archives.
    """
    if not user:
        return None
    own = owner(db, tid)
    if own and own == user["email"]:
        return "owner"
    if user["role"] == "admin":
        exists = db.execute("SELECT 1 FROM trips WHERE id=?", (tid,)).fetchone()
        return "admin" if exists else None
    if not own:
        return None
    row = db.execute(
        "SELECT permission,attendee FROM demo_trip_grants WHERE trip_id=? AND email=?",
        (tid, user["email"]),
    ).fetchone()
    return ("edit" if row["attendee"] else row["permission"]) if row else None


FULL_ACCESS = ("owner", "admin")


def assign(db, tid, user, email):
    target = account(db, email or user["email"])["email"]
    if target != user["email"]:
        raise ValueError("New trips must belong to the signed-in account")
    db.execute("INSERT INTO demo_trip_owners VALUES(?,?)", (tid, target))


def grant(db, tid, user, email, permission, attendee=False):
    if rights(db, tid, user) not in FULL_ACCESS:
        raise ValueError("Only the trip owner or an administrator can change access")
    target = account(db, email)["email"]
    if target == owner(db, tid):
        raise ValueError("Owner already has full access")
    if permission == "remove":
        db.execute(
            "DELETE FROM demo_trip_grants WHERE trip_id=? AND email=?", (tid, target)
        )
        return
    if permission not in {"read", "edit"} or type(attendee) is not bool:
        raise ValueError("Choose read or edit access")
    db.execute(
        "INSERT INTO demo_trip_grants VALUES(?,?,?,?) ON CONFLICT(trip_id,email) DO UPDATE SET permission=excluded.permission,attendee=excluded.attendee",
        (tid, target, permission, int(attendee)),
    )


def info(db, tid, user):
    r = rights(db, tid, user)
    attendee = db.execute(
        "SELECT attendee FROM demo_trip_grants WHERE trip_id=? AND email=?",
        (tid, user["email"]),
    ).fetchone()
    return {
        "owner_email": owner(db, tid),
        "attendee": bool(attendee and attendee[0]),
        "shared_with_me": attendee is not None,
        "can_edit": r in ("owner", "admin", "edit"),
        "can_manage_access": r in FULL_ACCESS,
        "can_delete": r in ("owner", "admin", "edit"),
        "access": r,
    }


def grants(db, tid):
    return [
        dict(r)
        for r in db.execute(
            "SELECT * FROM demo_trip_grants WHERE trip_id=? ORDER BY email", (tid,)
        )
    ]


def attendees(db, tid):
    return [
        dict(r)
        for r in db.execute(
            """SELECT u.email,u.name FROM demo_users u WHERE u.email=(SELECT email FROM demo_trip_owners WHERE trip_id=?) OR u.email IN (SELECT email FROM demo_trip_grants WHERE trip_id=? AND attendee=1) ORDER BY u.name""",
            (tid, tid),
        )
    ]


def acknowledge(db, tid, user, through=None):
    if not rights(db, tid, user):
        raise ValueError("No access")
    if through is not None:
        if (
            type(through) is not int
            or not db.execute(
                "SELECT 1 FROM changes WHERE id=? AND trip_id=?", (through, tid)
            ).fetchone()
        ):
            raise ValueError("Reviewed change is not in this trip")
        latest = through
    else:
        latest = db.execute(
            "SELECT MAX(id) FROM changes WHERE trip_id=?", (tid,)
        ).fetchone()[0]
    if latest is not None:
        db.execute(
            "INSERT INTO demo_acknowledgments VALUES(?,?,?) ON CONFLICT(trip_id,email) DO UPDATE SET change_id=MAX(demo_acknowledgments.change_id,excluded.change_id)",
            (tid, user["email"], latest),
        )
    return latest


def reviewed_through(db, tid, user):
    row = db.execute(
        "SELECT change_id FROM demo_acknowledgments WHERE trip_id=? AND email=?",
        (tid, user["email"]),
    ).fetchone()
    return row[0] if row else 0


def _delegate(user):
    return (user.get("acting_by") or {}).get("email")


def person(user):
    """Who is at the keyboard and whose account they're using, as one string."""
    return f"{_delegate(user) or user['email']}>{user['email']}"


def own_change(change, user):
    """Whether this person (as the same delegate, if any) made the change."""
    return change["actor_email"] == user["email"] and change[
        "actor_delegate"
    ] == _delegate(user)


def attribute_changes(db, user):
    """Credit changes made in this request to the user (and their delegate)."""
    delegate = (user.get("acting_by") or {}).get("email")
    db.create_function("hoku_actor", 0, lambda: user["email"])
    db.create_function("hoku_delegate", 0, lambda: delegate)
    db.execute(
        """CREATE TEMP TRIGGER IF NOT EXISTS hoku_change_actor AFTER INSERT ON main.changes
        WHEN NEW.actor_email IS NULL BEGIN UPDATE changes SET actor_email=hoku_actor(),actor_delegate=hoku_delegate() WHERE id=NEW.id; END"""
    )


def unread(db, tid, user):
    return db.execute(
        # A delegate's changes count as new for the person they acted for. Edits to
        # the trip notes are listed in the history but need no review.
        "SELECT COUNT(*) FROM changes WHERE trip_id=? AND id>? AND kind<>'notes' AND NOT (actor_email IS ? AND actor_delegate IS ?)",
        (tid, reviewed_through(db, tid, user), user["email"], _delegate(user)),
    ).fetchone()[0]
