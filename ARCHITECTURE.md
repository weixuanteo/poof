# poof — Architecture

poof is a small self-hosted "drop a folder, get a link" server. You upload a static site (a ZIP, a single HTML file, or a folder), and poof stores it on disk and serves it back at a random, stable URL like `http://host/poof-a1b2c3d4/`. Sites expire automatically after a TTL (24 hours by default). It is built for throwaway sites produced by agents and scripts, so everything is discoverable over plain HTTP with `curl`.

There is no database, no build step, and no external services. The whole system is two Node.js files plus a static browser UI:

```
poof/
├── server.js     The entire HTTP server (Express app + config + expiry sweep)
├── cli.js        Optional process manager: `poof start|status|restart|stop`
├── public/       Browser UI: drop-zone page (index.html) and manage page (manage.html)
├── test/         node:test suites (smoke tests against a live server + CLI tests)
└── data/         Created at runtime: uploaded sites and their metadata (gitignored)
```

Dependencies are deliberately minimal: `express` (HTTP), `multer` (multipart parsing), `adm-zip` (ZIP extraction).

## The big picture

```
  agent / curl ──── POST /api/upload ────┐
                                         │        ┌──────────────────────┐
  browser ──── drag & drop on / ─────────┼──────▶ │  server.js (Express) │
                                         │        │                      │
  browser ──── GET /manage ──────────────┘        │  validate → extract  │
                                                  │  → write to disk     │
                                                  └──────────┬───────────┘
                                                             │
                                                  data/
                                                  ├── sites/poof-a1b2c3d4/   ← the actual files
                                                  │        ├── index.html
                                                  │        └── assets/app.js
                                                  └── meta/poof-a1b2c3d4.json ← createdAt, title, counts
                                                             │
  visitor ──── GET /poof-a1b2c3d4/… ◀────────────────────────┘  (served sandboxed)

  every 15 min: sweep deletes sites whose createdAt + TTL has passed
```

The filesystem *is* the database. A site is a directory under `data/sites/` plus one JSON file under `data/meta/`; listing sites means reading the meta directory, deleting a site means removing both. State survives restarts for free, and two files per site means cleanup is trivially atomic enough (site dir is removed before its meta file, so a half-deleted site simply stops being listed).

## server.js — the HTTP server

Everything lives in one file, organized as: config resolution → pure helpers (zip handling, path safety) → storage → the Express app factory (`createApp`) → the expiry sweep → `main()`.

### Configuration (`resolveConfig`)

Config comes from environment variables, overridden by CLI flags (`--port`, `--data-dir`, `--ttl-hours`, `--token`, `--sandbox`, …). Defaults: port 80, data in `./data`, 100 MB upload cap, 24-hour TTL, sandbox on, no auth token. `resolveConfig` is exported so `cli.js` can reuse it to predict the health-check URL of a server it spawns.

### Routes

| Route | Auth? | Purpose |
|---|---|---|
| `POST /api/upload` | token | Accept a site, return `{id, url, files, bytes, expiresAt}` (201) |
| `GET /api/sites` | token | List unexpired sites, newest first |
| `DELETE /api/sites/:id` | token | Remove a site (204) |
| `GET /api/config` | public | `{ttlHours, maxUploadMb}` so UIs/agents can show limits |
| `GET /healthz` | public | `{ok:true}`; echoes `X-Poof-Instance` when the CLI manages it |
| `GET /poof-xxxxxxxx/…` | public | Serve an uploaded site's files |
| `GET /` | public | Browser → drop-zone UI; curl/agents → plain-text upload instructions |
| `GET /manage` | public page | Management UI (its API calls need the token) |

"token" means: if `POOF_TOKEN` is set, the request must carry `Authorization: Bearer <token>`; otherwise the endpoint is open. Viewing uploaded sites never requires the token.

The root route sniffs the client: if the `Accept` header wants HTML and the `User-Agent` doesn't look like a CLI tool (curl, wget, axios, …), the browser UI is served; otherwise the response is plain-text instructions with copy-pasteable curl commands. This is how agents self-discover the API.

### The upload pipeline

Upload handling is the heart of the server and runs in three stages:

**1. Body intake.** The route first requires a `Content-Length` header (chunked encoding → 411) and rejects anything declaring more than the configured cap, so memory use is bounded *before* any parsing. Then it branches on `Content-Type`:

- `application/zip` (or `octet-stream` that starts with the ZIP magic bytes `PK`) → the raw body is buffered as one ZIP.
- `multipart/form-data` → parsed by multer into memory, accepting either a single `file` part (a `.zip` or an `.html` file) or repeated `files` parts whose filenames carry relative paths (folder upload).

Everything else is a 400. All uploads are buffered fully in memory — fine for the 100 MB-class payloads poof targets, and it keeps the code simple.

**2. Normalization to a file list.** Whatever came in is reduced to one shape: `[{name, data}]`.

- ZIPs are expanded by `zipFiles` with zip-bomb guards: at most 2,000 files (5,000 scanned entries), and the *uncompressed* total may not exceed 5× the upload cap. Symlinks and other non-regular entries are skipped.
- Every path goes through `safeRelativeName`, which rejects absolute paths, drive letters, `..` segments, and NUL bytes — no upload can write outside its own site directory.
- A single `.html` file becomes `index.html`.
- `unwrapSingleDir`: if there is no root `index.html` but every file shares one top-level folder (the classic "zipped mysite/" case), that folder prefix is stripped so `index.html` lands at the site root.
- `validateFileTree` rejects sets where a path is needed as both a file and a directory (e.g. `a` and `a/b`).

**3. Storage (`storeUpload`).** `reserveSite` generates a random ID (`poof-` + 8 chars from `crypto.randomBytes`) and claims it by `mkdir` — creation of the directory is the atomic lock, so concurrent uploads can never collide on an ID. Files are written with the `wx` flag (fail if exists), then the metadata JSON (`id`, `createdAt`, file/byte counts, and the `<title>` scraped from `index.html`) is written last. The meta file's existence is what makes a site "real": it is written last on create and, on any failure, both the site dir and meta file are rolled back.

### Serving uploaded sites — the security model

`GET /poof-xxxxxxxx/<path>` maps the URL onto `data/sites/<id>/<path>` with defense in depth: the path is re-checked with `safeRelativeName`, resolved with `path.resolve` and verified to stay inside the site root, and then re-verified against `fs.realpath` so even a symlink smuggled onto disk can't escape. Directory requests fall back to their `index.html`. Anything else is a friendly 404 page.

The key design problem: **uploaded sites are untrusted code served from poof's own origin**, right next to the admin UI that keeps the upload token in `localStorage`. poof neutralizes this with a `Content-Security-Policy: sandbox …` header on every served site file (unless `POOF_SANDBOX=0`). The sandbox gives each page an *opaque origin*: scripts, forms, and popups still work, but the page cannot read the real origin's cookies/localStorage or call the API with ambient authority. `Access-Control-Allow-Origin: *` is added so those opaque-origin pages can still `fetch()` their own assets.

HTML is served with `Cache-Control: no-cache` (revalidate every time), other assets get 5 minutes.

### Expiry

There is no scheduler beyond `setInterval`: on startup and every 15 minutes, `sweepExpired` reads all meta files, and any site whose `createdAt + ttlHours` has passed gets its directory and meta file deleted. The list endpoint also filters expired sites out, so a site never appears after its deadline even if the sweep hasn't run yet. (Note: expired-but-unswept sites are still *servable* until the sweep removes them.) `ttlHours = 0` disables expiry entirely.

## cli.js — the background process manager

`cli.js` is the `poof` bin (`poof start|status|restart|stop|help`). It does not import the Express app; it **spawns `server.js` as a detached child** with stdout/stderr appended to a log file, then tracks it via a state file:

- `~/.poof/server.json` — pid, a random `instanceId`, health URL, the args/cwd/env used, start time (0600 perms; dir 0700; written atomically via temp-file + rename).
- `~/.poof/server.log` — server output.

One managed instance per state directory (override with `POOF_STATE_DIR`).

The `instanceId` is the trick that makes this robust: it is passed to the child as `POOF_INSTANCE_ID`, which the server echoes back in the `X-Poof-Instance` header on `/healthz`. So `status` and `start` don't just check "is the pid alive and is something answering on that port" — they check that the thing answering is *the exact process the CLI started*, not a stale pid reused by another program or a different server on the same port.

- `start` refuses to run if a managed instance is alive, spawns the child, and only reports success after `/healthz` passes with the right instance ID (8 s budget); on failure it prints the last log lines.
- `stop` sends SIGTERM, escalates to SIGKILL after 5 s, and clears the state file.
- `restart` stops, then re-launches with the *previous* args, cwd, and saved poof-related environment variables — unless new options are given.

## public/ — the browser UI

Two static pages, served by `express.static`:

- `index.html` — the drop-zone landing page: drag a folder/ZIP/HTML file, it POSTs to `/api/upload` and shows the resulting link. Reads `/api/config` to display limits.
- `manage.html` (at `/manage`) — lists sites via `/api/sites` with delete buttons; stores the bearer token in `localStorage` when auth is on (which is exactly what the CSP sandbox protects from uploaded sites).

`public/designs/` holds ten alternative visual mockups of the landing page (terminal, brutalist, sticker, …) — design exploration artifacts, not served routes.

## test/

- `smoke.test.js` — end-to-end tests that boot the real app and exercise upload formats, path-traversal rejection, sandbox headers, expiry, and auth.
- `cli.test.js` — tests for the CLI lifecycle (start/status/stop, stale state handling).

Run with `npm test` (uses Node's built-in `node:test`; no test framework dependency).

## Design choices worth knowing

- **Filesystem as database.** No migrations, no locks beyond `mkdir`/`wx` atomicity, trivially inspectable state. The trade-off is accepted: listing is O(number of sites) and there's no cross-machine replication — right-sized for a personal/team drop server.
- **Everything buffered in memory.** Bounded up front by the `Content-Length` check, so the simplicity is safe.
- **Random unguessable IDs are the only privacy.** Anyone with a site URL can view it; the token only gates upload/list/delete.
- **HTTP-first, proxy-friendly.** poof itself speaks plain HTTP and trusts `X-Forwarded-Proto` when building the URLs it returns, expecting an HTTPS reverse proxy in front for real deployments.
