# Hoku development instructions

## What this is

Hoku (formerly Waypoint) is a trip-planning app for a group of friends. It runs behind the group's own secure portal (Cloudflare Access), and each person's email address is their identity. It is **not** an official, military or government travel system, and nothing in it handles controlled or classified information. Do not add official-travel safeguards, sensitivity attestations, "fictional data only" restrictions or approval gates. Some of these were added by an earlier agent and are being removed (see `docs/HANDOFF.md`).

## Environment

- The installation on port 8790 (`instance/hoku.db`, or the pre-rename `instance/access-demo.db` until it is renamed) is the single interactive development environment. It currently holds test data. Do not create a second interactive app, demo workspace or live database.
- Automated tests use temporary databases. Never run seed or fixture scripts against the interactive database unless the user asks.
- Do not add sample trips or accounts to the interactive database unless the user asks.
- Never commit databases, uploaded documents, API keys, tokens or `.env` files. `.gitignore` already excludes them.
- Never commit real trips or real people's names or emails. Tests and fixtures use made-up data only. The commit check (`.githooks/`, `scripts/check_private.py`, terms in the untracked `.private-terms`) blocks them; keep it on (`git config core.hooksPath .githooks`) and never bypass it with `--no-verify`.

## Product decisions (current)

- **Identity:** Cloudflare Access authenticates users; the app trusts the verified Cloudflare identity (email). That integration is deferred to the move to the host server; until then the start-page account chooser stays as the development sign-in.
- **Sharing:** each trip has an owner plus individual **Editor** or **Read only** grants. Coordinator roles were dropped.
- **Delegation:** a person can name delegates (for example a secretary) who sign in as themselves and switch to "acting for" that person, with everything except administrator powers. Changes are recorded as "delegate for person".
- **Documents:** dropping a document in is all it takes: the local model reads it (images and scans with a vision model), adds the dated plans that check out to the agenda (with one-click undo) and keeps it for the trip assistant. There's no review step.
- **Administrators** can see and manage everything, including all trip details.
- **AI:** local models only (the user's or the host's hardware), for tasks such as reading documents. All model calls go through `ai.py`, which supports Ollama and OpenAI-compatible endpoints (including model routers). Each task can use a specific model or "auto". Admins configure this under **AI settings**. Don't call a model service directly from other modules.
- **External data:** use live, real data wherever it's reasonable (flight schedules and status, address and place search, and so on).
- **Automated email ingestion** is out of scope. Manual upload and pasted text stay.

## How to work

- Read `README.md` and the current-state section of `docs/HANDOFF.md` before changing behavior.
- Before building a feature, say what is actually implemented and any real limitations. Don't present a partial or simulated feature as complete.
- Once a task is approved and in scope, carry it through: implement, run the tests, check the UI, and report the results honestly.
- Keep code formatted: Python with `black`, and `static/` with `prettier` (see `README.md`). Formatting-only changes go in their own commit.
- Update `docs/HANDOFF.md` when behavior or decisions change. Record requirements separately from implementation status, and only mark something done once it has been verified.
- GitHub: `traxtar3/Hoku` (**public**, by the owner's choice; strip any financial or personal trip data before publishing, though the author's name on commits is fine; renamed from `traxtar3/Waypoint` on 2026-12-11, and GitHub redirects the old name), branch `main`. Commit or push only when the user asks. Include these `.md` files when publishing.
