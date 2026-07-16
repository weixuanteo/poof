# poof

poof is a tiny self-hosted static-site drop server. Upload a ZIP, one HTML file, or a folder and it immediately returns a stable `/poof-xxxxxxxx/` URL. It is especially handy for throwaway sites produced by agents and scripts.

Requires Node.js 20 or newer.

## Quickstart

```sh
pnpm install
PORT=8080 pnpm start
```

The default port is 80. On macOS any user may bind it; on Linux either grant the capability once (`sudo setcap 'cap_net_bind_service=+ep' "$(command -v node)"`) or front poof with a reverse proxy. Avoid running the server itself as root — besides the security exposure, a root-created `./data` directory will break later unprivileged runs with `EACCES`.

The browser UI, when present, is served from `./public/`. Uploaded sites and metadata default to `./data/`.

## Background CLI

Install the repository's `poof` command once, then manage the server without
keeping a terminal open:

```sh
pnpm add --global .
poof start --port 8080
poof status
poof restart
poof stop
```

`start` waits for the HTTP health check before succeeding. `status` checks both
the recorded process and `GET /healthz`; a non-running or unhealthy server exits
with status 1. `restart` reuses the previous working directory, flags, and poof
environment configuration unless new server options are supplied.

By default, process state is stored in `~/.poof/server.json` and output is
appended to `~/.poof/server.log`. Set `POOF_STATE_DIR` to use another directory.
Only one CLI-managed poof instance is supported per state directory. The
foreground `pnpm start` command remains available and is independent of the CLI.

## API

All errors are JSON in the form `{ "error": "message" }`. If `POOF_TOKEN` is configured, include `Authorization: Bearer TOKEN` when uploading, listing, or deleting sites. Uploaded site URLs and the visitor-facing config remain public.

Agents can discover all of this at runtime: `curl http://localhost:8080/` returns these upload instructions as plain text (browsers still get the drop UI).

### Upload a site

`POST /api/upload` returns `201` with the new ID, URL, file and byte counts, and expiration time.

Upload a raw ZIP body (the simplest agent-oriented form):

```sh
curl --data-binary @site.zip \
  -H 'Content-Type: application/zip' \
  http://localhost:8080/api/upload
```

Upload a ZIP as multipart form data:

```sh
curl -F 'file=@site.zip' http://localhost:8080/api/upload
```

Upload one HTML file:

```sh
curl -F 'file=@index.html' http://localhost:8080/api/upload
```

Upload a folder while preserving relative paths (repeat the `files` field and supply each relative filename):

```sh
curl -F 'files=@site/index.html;filename=index.html' \
  -F 'files=@site/assets/app.js;filename=assets/app.js' \
  http://localhost:8080/api/upload
```

With authentication enabled:

```sh
curl --data-binary @site.zip \
  -H 'Content-Type: application/zip' \
  -H 'Authorization: Bearer your-token' \
  http://localhost:8080/api/upload
```

Example response:

```json
{
  "id": "poof-a1b2c3d4",
  "url": "http://localhost:8080/poof-a1b2c3d4/",
  "files": 12,
  "bytes": 34567,
  "expiresAt": "2026-01-02T00:00:00.000Z"
}
```

ZIPs are limited to 2,000 files and five times the configured upload limit after decompression. Unsafe archive and folder paths are rejected. A ZIP or folder upload contained in one enclosing directory is automatically unwrapped when it has no root `index.html`, so a dropped `mysite/` folder still serves its `index.html` at the site root.

### List sites

`GET /api/sites` returns unexpired sites newest first. When authentication is enabled, it requires the bearer token:

```sh
curl -H 'Authorization: Bearer your-token' http://localhost:8080/api/sites
```

```json
{
  "sites": [
    {
      "id": "poof-a1b2c3d4",
      "url": "http://localhost:8080/poof-a1b2c3d4/",
      "title": "Example",
      "createdAt": "2026-01-01T00:00:00.000Z",
      "expiresAt": "2026-01-02T00:00:00.000Z",
      "files": 12,
      "bytes": 34567
    }
  ]
}
```

Without `POOF_TOKEN`, omit the `Authorization` header.

### Public config

`GET /api/config` is public and returns the resolved retention and upload limits:

```sh
curl http://localhost:8080/api/config
```

```json
{ "ttlHours": 24, "maxUploadMb": 100 }
```

### Management page

`GET /manage` serves the private-management UI. The page itself is public, while its site listing requires the bearer token when authentication is enabled.

### Delete a site

`DELETE /api/sites/:id` returns `204` when successful and `404` for an unknown ID.

```sh
curl -X DELETE http://localhost:8080/api/sites/poof-a1b2c3d4
```

With authentication:

```sh
curl -X DELETE \
  -H 'Authorization: Bearer your-token' \
  http://localhost:8080/api/sites/poof-a1b2c3d4
```

### Health check

`GET /healthz` returns `200 {"ok":true}`.

```sh
curl http://localhost:8080/healthz
```

## Configuration

CLI flags override environment variables.

| Environment variable | CLI flag | Default | Meaning |
|---|---|---:|---|
| `PORT` | `--port` | `80` | HTTP listen port |
| `HOST` | `--host` | `0.0.0.0` | Bind address |
| `POOF_DATA_DIR` | `--data-dir` | `./data` | Site and metadata storage directory |
| `POOF_MAX_UPLOAD_MB` | `--max-upload-mb` | `100` | Maximum upload body size in MiB |
| `POOF_TTL_HOURS` | `--ttl-hours` | `24` | Delete older sites during 15-minute sweeps; `0` keeps forever |
| `POOF_TOKEN` | `--token` | unset | Bearer token required for upload, listing, and delete |
| `POOF_SANDBOX` | `--sandbox` | `1` | Serve uploaded sites with a CSP `sandbox` (opaque origin); `0` disables |

## Security notes

- Uploaded sites are untrusted code running on poof's own origin, so they are served with a `Content-Security-Policy: sandbox` header. Scripts, forms, and popups work, but each page gets an opaque origin: it cannot read cookies or `localStorage` (including the browser UI's saved upload token) and cannot call the API with ambient authority. Sites that need `localStorage` for themselves will not work unless you disable this with `POOF_SANDBOX=0` — only do that on a server without a token, on a network where you trust every uploader.
- The bearer token travels in cleartext over HTTP. If the server is reachable beyond localhost and you rely on `POOF_TOKEN`, put poof behind an HTTPS reverse proxy (poof honors `X-Forwarded-Proto` when building returned URLs).
- Uploads require a `Content-Length` header (chunked transfer encoding is rejected with `411`) so the server can bound memory use before parsing.

Flags use a separate value, for example:

```sh
pnpm start -- --port 8080 --host 127.0.0.1 --data-dir /var/lib/poof
```

## Test

```sh
pnpm test
```
