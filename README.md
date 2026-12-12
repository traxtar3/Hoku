# Hoku

(Formerly Waypoint.)

A shared trip planner for a group of friends: trips, multi-city itineraries, flights and hotels, documents, and printable trip books. It is meant to run behind the group's own secure portal (Cloudflare Access), where each person signs in with their email address.

> **Status:** active development. Some restrictions left over from an earlier "official travel" assumption are still in the code and are being removed. `docs/HANDOFF.md` has the current state and roadmap.

## Run locally

Requires Python 3.10+ and a modern browser.

```sh
cd Hoku
python3 -m pip install --target .deps -r requirements.txt   # optional: PDF text extraction (pypdf)
python3 app.py
```

Open http://127.0.0.1:8790. The server listens on loopback only, and data lives in `instance/hoku.db` (an existing `instance/access-demo.db` from before the rename is still used until it is renamed). Restart the server after changing Python code; changes under `static/` take effect on page reload.

| Variable | Purpose | Default |
|---|---|---|
| `HOKU_PORT` | HTTP port | `8790` |
| `HOKU_DB` | Database file to use | `instance/hoku.db` |
| `HOKU_AI_API` | Model service type: `ollama` or `openai` (any OpenAI-compatible API) | `ollama` |
| `HOKU_AI_URL` | Model service address | `http://127.0.0.1:11434` |
| `HOKU_AI_KEY` | API key for the model service, if it needs one | none |
| `HOKU_MODEL` | Default model name, or `auto` | `auto` |
| `HOKU_AI_AUTO_MODEL` | Model name to send for "auto" when the host has a model router (for example `auto`) | none |
| `HOKU_AI_TIMEOUT` | Seconds to wait for a model reply | `120` |
| `HOKU_AI_MAX_CONTEXT` | Largest context window (tokens) to request from Ollama; requests are sized to the prompt | `32768` |
| `HOKU_CITY_DATA` | City/time-zone reference file (CSV `label,city,zone`, or GeoNames `.txt`/`.tsv`/`.zip`) | `reference-data/cities500.zip` if present |
| `HOKU_FLIGHTAWARE_KEY` | FlightAware AeroAPI key for flight lookup and status (an admin can also enter it under Flight data, which takes precedence) | none |
| `HOKU_ADDRESS_SEARCH_URL` | Live address search (a Photon `/api` endpoint), or `off` | `https://photon.komoot.io/api/` |

Settings named `WAYPOINT_*` from before the rename still work.

Administrators can change all of the AI settings in the app (dashboard → **AI settings**); saved settings override the environment variables. Each AI task can use the default model, a specific installed model, or **Auto**. Auto sends the router name if one is set, so a model-routing service on the host can choose; otherwise Hoku picks the largest installed model that can do the task. Without a reachable model service, the app still works and AI features say the model is unavailable.

City autocomplete uses the GeoNames `cities500` catalog when it's downloaded into `reference-data/` (with `admin1CodesASCII.txt` and `countryInfo.txt`). GeoNames data is [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/).

## Test and format

```sh
python3 -m unittest discover -s tests
node --check static/app.js
```

Tests create temporary databases and never touch `instance/`.

Formatting (Python with black, frontend with prettier):

```sh
pipx run black *.py tests/*.py fixtures/*.py scripts/*.py
npx prettier@3 --write static/app.js static/style.css static/index.html
```

## Keep real data out of git

Only made-up trips and people go into the repository (the demo accounts at `example.invalid` and `demo.now`, the sample trip and the faux fixtures). A commit check enforces this. Turn it on once per clone:

```sh
git config core.hooksPath .githooks
```

Before each commit, `scripts/check_private.py` looks at what is staged and blocks:

- databases, `instance/` and `.env` files;
- any text (in files or the commit message) containing a private term.

Private terms are each line of `.private-terms`, a file that is not tracked and holds real emails and names. They also include what the local databases hold: account emails and names (except the demo accounts), trip titles, longer agenda, hotel and document titles, confirmation numbers and traveler names. Names the project already ships are allowed. The message names only the file and the first three letters of the term.

## What it does today

- **Trips:** create and edit trips, set status (Proposed, Planning, Ready, In progress, Complete, Cancelled), and filter the dashboard. Each trip gets a unique six-character reference code. Deleted trips can be restored for 180 days.
- **Itinerary:** multiple destinations with automatic time zones, flights with separate departure and arrival dates and zones, linked hotel check-in/check-out, flight lookup by airline and number (FlightAware AeroAPI: live data from two days before departure, published schedules up to a year ahead) with live status, gates and delays, plus restaurants, tours, car rentals and other events, and Notes: a moment with no duration ("Change clothes"), optionally a placeholder showing "File needed" until a document is attached (a facility map). List and calendar (drag to move or resize) views, overlap warnings, confirmation numbers that copy when clicked, and change history (behind the "New changes" banner and a Change history button).
- **People:** trip owners share with individual Editor or Read only access. Admins have full access to every trip and can add, deactivate, remove, promote and demote users. Each person can mark changes as reviewed.
- **Delegation:** under Account settings, anyone can add delegates (a secretary, a partner). A delegate signs in as themselves and chooses "Act for …"; they can then do everything that person can, except administrator tasks. The change history shows "Delegate for Person", and those changes count as new for the person.
- **Calendar:** a month view of the trips you own or are traveling on.
- **Documents:** drag files anywhere onto an open trip, or use + Add document, (TXT, MD, EML, PDF, PNG, JPEG, WEBP) or paste text. Originals are kept. In the background the local AI reads each one (images and scanned PDFs with a vision model), gives it a title, type and summary, and adds the dated flights, hotel stays and activities that check out against the trip (dates, cities and time zones, not already there). The document card lists what was added (with Undo), what wasn't and why (with "Add by hand"), and plans mentioned without a date. Files attached to an agenda item are read as background only.
- **Trip notes:** one plain-text box per trip, shared by everyone on it. Anyone who can see the trip can read it; people who can edit the trip type straight into it and it saves by itself. If two people write at once, text added at the end is combined automatically; otherwise you choose "Keep both" or "Use the other version". Unsaved typing is kept in the browser until it's saved. Notes are not in the trip book.
- **Trip assistant:** ask about a trip, or ask for help preparing ("Help me prepare for my meeting with the mayor"). The local AI uses the trip's agenda, hotel stays, travelers, trip notes and documents (favoring files attached to the item you ask about), keeps general knowledge in a separate labeled section, and links to the items it used. It only reads; people who can edit can add an answer to the trip notes, marked as AI-generated.
- **Trip book:** the day-by-day agenda on bordered US Letter pages, to print, save as PDF or export to Word, for any trip you can open. Cancelled items are left out.

Known gaps (being worked on): no real portal sign-in yet (a development account chooser stands in) and scanned PDFs are read only when their pages are JPEG or plain RGB/gray images (other encodings need an imaging library). Flight lookup needs a FlightAware AeroAPI key. See `docs/HANDOFF.md`.

## Project layout

| Path | Contents |
|---|---|
| `app.py` | HTTP server, database setup and migrations, all API routes, retention job |
| `access_demo.py` | Accounts, sessions, trip ownership and sharing, admin user management |
| `itinerary.py` | Destinations, time-zone math, agenda items, hotel stays |
| `ai.py` | Model service settings, model discovery and selection (including auto), chat calls |
| `intake.py` | Document upload and storage, text extraction, image reading (vision) |
| `doc_reader.py` | Reads a document with the model: summary and agenda items; checks items against the trip, adds them, undo |
| `doc_worker.py` | Background queue that processes uploaded documents one at a time |
| `trip_notes.py` | Shared trip notes: storage, revision check, change-history entry |
| `assistant.py` | Trip assistant: builds the trip context, asks the model, checks citations |
| `book_export.py` | Trip-book agenda lines (shared by the preview and Word) and the Word (.docx) export |
| `location_reference.py` | Offline city catalog (names and time zones) |
| `address_search.py` | Live address and place search (Photon, OpenStreetMap data) |
| `sample_data.py` | Sample documents for the sample trip in a brand-new development database |
| `seed_*.py`, `fixtures/` | Sample data generators, for tests only |
| `static/` | Single-page frontend (`index.html`, `app.js`, `style.css`) |
| `tests/` | Automated tests |
