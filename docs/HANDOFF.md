# Hoku handoff (living specification)

## Current state (2026-12-04)

Hoku (formerly Waypoint) is a trip planner for the user and their friends, running behind the group's Cloudflare Access portal. Earlier development wrongly assumed official or military travel, and that assumption added restrictions that are now being removed. Nothing in this project handles controlled or classified information.

Verification at this checkpoint (document redesign, image reading, delegation): 51 automated Python tests pass (AI features against a fake model server) and the JavaScript syntax check passes. Live on local Ollama (`qwen3.5:9b`, which also has vision), with a throwaway database: a pasted itinerary added 7 of 7 items (about 33 s); the user's airline receipt added 4 of 4 flights on the trip it belongs to (about 25 s); a screenshot was read by the vision model (about 17 s); background notes attached to a meeting produced a useful preparation brief with document facts and labeled general background (about 16 s). In the browser: the document cards and the Account settings delegation section render. Follow-up the same day: the user reported drag-and-drop still failing (the upload button worked). Files can now be dropped anywhere on an open trip page, with a steady highlight and an "Uploading…" line in the documents panel; checked in the in-app browser with simulated drag events (highlight, drop routing, dialog drop area). Verified by the user in Safari the same evening: dragging a screenshot from Finder onto the trip uploaded it and it was read in the background. While diagnosing, an old Safari tab that had been through several stuck drags stopped receiving drag events at all (and left Finder unable to move files until relaunched); a fresh tab worked. If drag and drop seems dead, try a new tab before debugging. The act-as switch was then verified by the user in the browser. Earlier: trip-book PDF and Word export validated by the user.

### Decisions

| Topic | Decision |
|---|---|
| Identity | Cloudflare Access; the user's email is their identity. **Deferred to the host server:** the start-page account chooser stays as-is for development. See "Moving to the host server" below. |
| Hosting | The whole system will move to a friend's server with more GPUs and local models. That server's admin will set up Cloudflare Access. |
| Sharing | Trip owner plus individual Editor or Read only grants. Coordinator roles: dropped. |
| Delegation | **Requested 2026-12-04** ("give my secretary access to do everything on my behalf but not my email login"). Chosen design: act-as switch. Delegates sign in as themselves, switch to "acting for" the person, get everything except admin powers; changes are recorded as delegate-for-person and count as new for the person; revoking takes effect immediately. |
| Documents | **Decided 2026-12-04:** no review step. Dropped documents are read automatically; agenda items that check out are added (Tentative, or Confirmed with a confirmation number); the rest are listed with the reason; one-click undo. Documents also serve as context for the assistant (for example background on a person you're meeting). Preparation suggestions (talking points, read-aheads) were retired in favor of asking the assistant. |
| Change history | **Decided 2026-12-04:** the sidebar panel is hidden as an experiment ("hide it and see if we miss it"). Changes are still recorded; the "New changes" banner opens a review dialog, and a small "Change history" button sits beside Delete trip. |
| Administrators | See and manage everything, including all trip details (implemented in step 2). |
| AI | Local models on the user's or host's hardware. Admins choose the model service and a model per task, or Auto (implemented in step 4a). The host server has a model-routing agent; its exact interface is still unknown. |
| External data | Use live, real data to the extent reasonable: flight schedules and status, address and place search. **Address search (2026-12-04):** Photon (photon.komoot.io, OpenStreetMap data, no key), called from the server; switchable with `HOKU_ADDRESS_SEARCH_URL`. **Flights (2026-12-05):** FlightAware AeroAPI. Scraping flightaware.com pages was considered and rejected: its terms allow site access only by a person in a browser, with an exception for its APIs. The key belongs to the group (admin Flight data setting or `HOKU_FLIGHTAWARE_KEY`) and never reaches the browser. |
| Email ingestion | Dropped; manual upload and pasted text remain. |
| Legacy single-user app | Removed 2026-12-11: there is one mode, with accounts, and every trip request needs a signed-in user. `HOKU_ACCESS_DEMO` no longer does anything. Nothing reads `instance/hoku-legacy.db`; the file was left in place for the user to delete or keep. The `travelers` table is retired but stays in the schema so existing databases remain compatible (people come from trip sharing). `HOKU_DB` can point the app at another database file. The sample-trip scripts (`seed_benchmark.py`, `seed_multicity.py`) refuse to run unless `HOKU_DB` is set. |
| Name | A new Hawaiian-flavored name is under discussion (candidates: Holoholo, Huakaʻi). |

### Feature status

| Area | Status |
|---|---|
| Trips: create, edit, status, delete/restore, 6-character reference codes | Working |
| Multi-destination itineraries with time-zone resolution, DST and date-line handling | Working |
| Agenda list and calendar (drag/resize) views, overlap warnings | Working. The Reservations tab was removed 2026-12-11 (it repeated what the list shows). Clicking a confirmation number, in the list or in item details, copies it and shows a brief "Copied!" bubble; by request the number keeps its plain look, with no underline, color or button. List view shows a status tag only for Tentative or Cancelled items (Confirmed is the norm and shows nothing). Overlaps appear as an "Overlap" tag next to the kind and status, with the other items named in its tooltip; Cancelled items and Notes never count as overlapping. On the dashboard, a trip's title opens it, like Open trip. On the list, a flight shows its route with no title (click the route for details), plus its confirmation number and notes. The Cancelled label is red |
| Notes (agenda items with no duration) | Working: one time, optional address and city, optional "Placeholder for a file" that shows File needed until a document is attached to the note. Never counted as an overlap; can be moved but not resized in the calendar; no status shown. Stored as kind `Note` with end = start; `events.needs_file` holds the placeholder flag. |
| Hotel stays with linked check-in/out markers | Working |
| City autocomplete (offline GeoNames catalog) | Working |
| Sharing (Editor / Read only), per-user change acknowledgment | Working |
| Delegation (act-as) | Working, verified by the user in the browser: Account settings → add/remove delegates; "Act for …" and "Back to my own account"; header shows who is acting for whom |
| User admin: add, deactivate, remove, promote/demote, last-admin protection | Working |
| Account-removal cleanup and retention (below) | Working |
| Documents: drop in, background reading, auto-added agenda items, undo, "Add by hand" for the rest, "Read again" | Working (needs a reachable model service); processed one at a time in a background thread, the page refreshes while documents are being read; unfinished documents are requeued on restart |
| AI settings (admin) | Working: Ollama or OpenAI-compatible service, address, optional API key, default model, per-task model (specific or Auto), router name for Auto, timeout, connection check |
| Trip book: agenda only, print/PDF and Word export | Working for any trip the user can open. One fixed layout with no options, following the user's own trip book (black day bars, bulleted `0900-1000:` times, red `(Conf # …)`, blue overnight and red connection lines, double page border, `Page \| n`). `book_export.agenda_days` writes the lines for both the preview and Word; the browser splits them into Letter sheets (`demoBook`). Left out: cancelled items, and fare class, meal and aircraft in flight notes. The Word file has not been opened in Microsoft Word itself |
| Dashboard calendar | Working; shows trips the user owns or travels on (attendee), excluding deleted and cancelled |
| Administrators | Full access to every trip (view, edit, share, delete, restore, permanently delete), including ownerless archives; "All trips" scope on the dashboard |
| Trip notes | Working (2026-12-12), tried in the browser at desktop and phone width on a throwaway database. First panel in the trip page's side column, above Travel team. One plain text per trip in `trip_notes` (body, revision), up to 100,000 characters. Reading needs access to the trip; saving needs edit rights. Saves about a second after typing stops and on leaving the box. Each save names the revision it started from; a stale one gets 409 with the current version. The browser (`TripNotes` in `static/app.js`) then merges if the other change only added text at the end, else offers Keep both (every line of both versions) or Use the other version. The box element is moved, not rebuilt, when the trip page redraws, which keeps the cursor and scroll position. Unsaved text is kept in localStorage (`hoku-notes-draft|<signed-in person>><account in use>|<trip>`) and removed when saved or when the person changes profile, after a warning. Others' edits are picked up every 20 seconds. Saves also name the person, so a page left open after a profile switch in another tab can't save as someone else. History shows "Trip notes edited" without the text, one entry per person per burst (10-minute gap); those entries have `changes.kind='notes'` and never count as changes to review. Deleting and restoring a trip keeps notes; permanent deletion removes them. Not in the trip book. Not tried on a real phone |
| Trip assistant | Working (needs a reachable model service): questions about the trip are answered only from its agenda, hotel stays, travelers, trip notes and documents; preparation requests get a brief that uses the related documents first (favoring files attached to the agenda item asked about) plus general knowledge in a labeled section; links to the items used; keeps the last 4 exchanges (cleared when the profile changes); read only. Trip notes are one citable source (`N1`), sent as data; over 8,000 characters, only passages matching the question are sent. Editors get "Add to trip notes" under each answer, which appends the question, answer and source names marked as AI-generated. Long documents are searched by keyword overlap (about 20,000 characters sent). |
| Agenda items from documents | Working (needs a reachable model service): see Documents above. Long documents are read in 8,000-character parts, up to 48,000 characters. Missing hotel times default to 15:00/11:00 and missing end times to one hour. Cities resolve to trip destinations or the city catalog using state/country when given; an unqualified name picks the most populous match. |
| Image reading (vision) | Working for PNG/JPEG/WEBP and for scanned PDFs whose pages are JPEG or plain RGB/gray images (up to 10 pages); other PDF image encodings would need an imaging library (Pillow) |
| Live flight lookup and status | Working: tried against the real AeroAPI on 2026-12-11 through `flight_data.py` (live lookup, live status of a saved flight, and a published schedule five weeks ahead; the `/schedules`, `/airports` and `/operators` fields match). Adding a looked-up flight from the browser with the real key hasn't been tried yet. Add flight → airline code, number, date → Find flight lists matching flights in local airport times → Add flight places both cities (trip destination or catalog, matched by time zone) and saves it as Confirmed (the default for items people add themselves since 2026-12-05; items added from documents stay Tentative without a confirmation number). Dates within 2 days ahead (and 10 back) use `/flights` with live status; later dates use `/schedules` (up to a year). Flight details have Check live status (any trip member), with a button to save changed gates and terminals. Admin "Flight data" dialog stores the key. Tested against a fake AeroAPI server; checked in the browser without a key (Flight data dialog opens; Find flight and Check live status show the "isn't set up yet" message; a flight 6 days out shows "Live status starts two days before departure"). Manual entry remains. |
| Address and place search | Working: suggestions as you type in Address / location fields, nearby results first; typed text always accepted. Needs internet; quietly shows nothing if the service is unreachable. |
| City and time zone for new items | Working: inferred from the itinerary (hotel stay covering the time, else last arrival, else next departure; local rides ignored) or from a trip city named in the address; shown as a quiet hint under the address ("Time zone: Honolulu (HST) · change"); the city list appears only on "change" or when the city can't be worked out. The document reader uses the same rule when a document gives no city. |
| Cloudflare Access sign-in | Not implemented |
| Keeping real data out of git | Working (2026-12-10): pre-commit and commit-msg hooks run `scripts/check_private.py`, which blocks databases, `instance/` and `.env`, and any staged text or commit message containing a private term. Terms come from the untracked `.private-terms` plus real-looking names and titles in `instance/*.db`; demo accounts and names already shipped are allowed. Tested with a made-up trip in a temporary repository, and on this repository (a staged file with a real trip title and a message with a real email were both blocked). The repository and its full history were checked first, and no real trip or email was in them. Each clone must enable the hooks with `git config core.hooksPath .githooks`. |

### Retention rules

- Deleted trips are kept for 180 days, then purged automatically (the check runs at startup and every minute).
- Deleting an individual agenda item or document removes it immediately. Attachments of a deleted agenda item move to the trip's documents.
- When a user is removed, trips where they were the only traveler are archived with the 180-day rule. Shared trips they owned transfer alphabetically to another traveler and are archived automatically 30 days after the trip ends.

### Restrictions left over from the official-travel assumption

Removed in roadmap steps 4b–4c: the sample-only trip assistant (`demo_reference.py`) and agenda import (`fixture_agenda.py`), which accepted only hash-matched sample files (the cause of "can't import real documents"), their `fixture_agenda_imports` table (dropped at startup) and the old benchmark harness. Sample documents for a new database moved to `sample_data.py`.

Removed in roadmap step 2:

- The "personal civilian calendar" opt-in. The `trips.personal_civilian_calendar` column remains only so existing databases stay compatible; nothing reads or writes it.
- The required "Approved non-sensitive material only" upload checkbox (the server no longer checks `non_sensitive`).
- The "fictional / non-sensitive / don't extract locations or booking codes" limits in the AI prompts. Summaries now keep practical travel details.
- The admin reference-code-only view (`/api/admin/trips` is gone) and admin-blind trip access.
- Owner-only rules for sharing and permanent deletion now also allow administrators.
- "Travel & Engagement" branding and "Engagement reference" labels; dates now display US style (`Dec 4, 2026`), including the Word export.

Still to remove:

1. The app makes no external requests. Live data is step 5.
2. Seeded fictional accounts (`*@example.invalid`, `*@demo.now`), the sample "Community arts conference" trip, and the development account chooser. Kept for development; replace during the move to the host server.

## Roadmap (agreed order)

1. **Docs and readability** (done): docs rewritten, and code reformatted with black and prettier with no behavior change (the Python and JavaScript ASTs were verified identical).
2. **Remove the leftover restrictions and give admins full access** (done; see above for what remains and where it moves).
3. **Cloudflare Access identity:** deferred to the host server move (see below).
4. **AI upgrade**, in parts:
   - 4a. **Model settings** (done): `ai.py` and the admin AI settings screen.
   - 4b. **Trip assistant** (done): `assistant.py`.
   - 4c. **Agenda drafting** (done): `agenda_draft.py`.
   - 4d. **Image reading** (done): vision model for images and scanned PDFs (`intake.transcribe`).
   - Then (2026-12-04): documents redesigned to work without review (`doc_reader.py`, `doc_worker.py`); `agenda_draft.py` and preparation suggestions retired; delegation added.
   - Each new task gets its own entry in `ai.TASKS`, so it shows up in AI settings automatically.
5. **Live data:** address and place search done (Photon). Flight lookup and status implemented on FlightAware AeroAPI (2026-12-05); tried with the real service on 2026-12-11.
6. **Rename** (done 2026-12-04): the app is now **Hoku**: visible name, page title, header and footer, trip book and download names, messages, the assistant's prompt and docs. Settings are `HOKU_*` (the old `WAYPOINT_*` names still work, via `hoku_env.env`); the session cookie is `hoku_session`; browser-saved theme and names carry over. Completed 2026-12-11: the project folder is `Hoku`, the GitHub repository is `traxtar3/Hoku` (GitHub redirects `traxtar3/Waypoint`), and the database files are `instance/hoku.db` and `instance/hoku-legacy.db`. An existing `access-demo.db` or `waypoint.db` is still used when the new file doesn't exist, so rename the file with the server stopped (with any `-wal`/`-shm` files) to finish the switch. Old `WAYPOINT_*` settings and browser-saved `waypoint-*` values still carry over.

7. **Installable web app (PWA)** (requested 2026-12-11; not started): make Hoku installable from Safari's Add to Home Screen. Add a web app manifest (name, icons, theme colors, standalone display) and a service worker that caches the app shell and the trips a person has opened, so itineraries and documents load offline (for example on a flight). Then consider web push for flight-status changes (iOS 16.4+ when installed). Do it after the move to the host server, since offline caching, push and Cloudflare Access sign-in need to be checked together over HTTPS. A native iOS app was considered and deferred: its main extra would be share-sheet upload (iOS doesn't support the Web Share Target API), so revisit only if share-sheet intake or deeper offline use becomes a real need.

Other open requirements to discuss: partial-trip sharing, traveler-specific confirmation numbers, consolidating change history, remaining calendar and trip-book improvements, and production hosting (storage and backups).

## Moving to the host server

These notes are for whoever sets Hoku up on the friend's server (person or agent).

- **What to copy:** the git repository, plus `reference-data/` (GeoNames city files) and, if the group wants to keep existing records, `instance/hoku.db` (or `access-demo.db` if it was never renamed). Databases, uploads and keys are deliberately not in git.
- **Runtime:** Python 3.10+, standard library only; `pypdf` is optional for PDF text (`pip install --target .deps -r requirements.txt`). Start with `python3 app.py`. Port via `HOKU_PORT`.
- **Local AI:** set the model service in AI settings (or with the `HOKU_AI_*` variables in `README.md`). If the host's model-routing agent offers an OpenAI-compatible API, choose "OpenAI-compatible", set its address, and put its auto model name in "Router name for Auto". If it only routes behind Ollama's API, choose "Ollama". Saved settings live in the database `settings` table under `ai_config`; the API key is stored there in plain text and never sent to the browser.
- **Network:** the server binds to `127.0.0.1` only, so put Cloudflare Tunnel (`cloudflared`) on the same machine in front of it, with a Cloudflare Access application protecting the hostname.
- **Identity work still to do (code):**
  1. On each request, verify the `Cf-Access-Jwt-Assertion` header as a JWT (RS256) against the team's public keys at `https://<team>.cloudflareaccess.com/cdn-cgi/access/certs`, checking the application's AUD tag and expiry. Do not trust the `Cf-Access-Authenticated-User-Email` header on its own.
  2. Use the token's `email` claim as the user, replacing the cookie session in `access_demo.current()`. Decide whether unknown emails are auto-created as members or rejected.
  3. Bootstrap administrators, for example from a `HOKU_ADMIN_EMAILS` setting, and remove the seeded sample accounts and sample trip from first-run setup.
  4. Hide or remove the account chooser and `/api/demo-session` when Cloudflare identity is enabled; keep the chooser available for local development.
  5. Verifying RS256 needs a crypto library (for example `PyJWT[crypto]`); this would be the app's first required dependency.
- **Ownership data:** trip owners and sharing are keyed by email in `demo_trip_owners` and `demo_trip_grants`, so accounts carry over as long as people sign in with the same email.

## Architecture reference

- **Server:** Python standard-library `ThreadingHTTPServer` (`app.py`), listening on 127.0.0.1 only. One SQLite file. Migrations are additive and run at startup (`init()`). There is no build step.
- **Database connections:** always use `with connect() as db:`. The connection commits (or rolls back on an error) and closes when the block ends, so don't use `db` after it. Before 2026-12-11 connections were left open, one more per request, which would eventually have used up the server's file handles. `tests/test_connections.py` covers this.
- **Auth today:** `access_demo.py` keeps sessions in the `demo_sessions` table (SHA-256 of the token, the email and any acting-for), so sign-ins survive a server restart. They last 30 days; the cookie is `hoku_session` (HttpOnly, SameSite=Strict, Max-Age 30 days). The browser also remembers the last trip or trip-book screen (`hoku-last-view` in localStorage) and reopens it after a reload, so a phone that drops the page while in another app returns where it was. Write endpoints accept only JSON bodies.
- **Frontend:** a single-page app in `static/app.js` that renders by assigning `innerHTML` built from template strings (escaped with `esc()`). Uses the browser History API for back/forward.
- **Main tables:** `trips`, `events`, `destinations`, `hotel_stays`, `travelers` (retired, unused), `changes`, `documents`, `settings`, `document_agenda` (what each document added or couldn't add), `trip_notes`. Access tables: `demo_users`, `demo_trip_owners`, `demo_trip_grants`, `demo_acknowledgments`, `account_delegates`. Unused but kept for old databases: `preparation_proposals`.
- **Time handling:** events store local date and time plus an IANA zone per endpoint. UTC instants are derived, never guessed: non-existent DST times are rejected and repeated hours require choosing an occurrence.

### API routes

GET: `/api/health`, `/api/zones`, `/api/session`, `/api/trips`, `/api/trips/{id}`, `/api/personal-calendar`, `/api/trips/{id}/personal-book[.docx]`, `/api/trips/{id}/documents/{doc}[/source|/view]`, `/api/trips/{id}/notes`.

POST: `/api/demo-session`, `/api/account/delegates`, `/api/account/act-as`, `/api/admin/users`, `/api/admin/ai`, `/api/admin/ai/models`, `/api/location-reference`, `/api/trips`, and `/api/trips/{id}/` followed by `edit`, `lifecycle`, `access`, `acknowledge`, `events`, `events-preview`, `event-action`, `hotel-stays`, `destinations`, `documents`, `notes`, `assistant`, and `documents/{doc}/{remove|restore|rescan|undo-agenda}`.

## History (condensed)

Built in phases: a single-user prototype, then the multi-destination and time-zone model, then document intake and AI-drafted preparation suggestions, then a multi-user model with owner/Editor/Read only sharing (delegation tried and dropped), user administration and retention, and finally the trip-book PDF and Word export. A source-only baseline was published to `traxtar3/Waypoint` at commit `fe78865`. On 2026-12-04 the project was handed to a new agent and refocused as a friends' trip planner.
