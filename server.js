import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

import AdmZip from "adm-zip";
import express from "express";
import multer from "multer";

const SITE_ID_RE = /^poof-[a-z0-9]{8}$/;
const ZIP_TYPES = new Set([
  "application/zip",
  "application/x-zip-compressed",
]);
const HTML_RE = /\.html?$/i;
const ZIP_RE = /\.zip$/i;
const DEFAULTS = {
  port: 80,
  host: "0.0.0.0",
  dataDir: "./data",
  maxUploadMb: 100,
  ttlHours: 24,
  token: undefined,
  sandbox: true,
};

function booleanOption(value, fallback) {
  if (value === undefined || value === "") return fallback;
  return !["0", "false", "off", "no"].includes(String(value).toLowerCase());
}

function numberOption(value, fallback, name, { allowZero = true } = {}) {
  if (value === undefined || value === "") return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || (!allowZero && parsed <= 0) || (allowZero && parsed < 0)) {
    throw new Error(`Invalid ${name}: ${value}`);
  }
  return parsed;
}

export function resolveConfig(argv = process.argv.slice(2), env = process.env) {
  const config = {
    port: numberOption(env.PORT, DEFAULTS.port, "PORT"),
    host: env.HOST || DEFAULTS.host,
    dataDir: env.POOF_DATA_DIR || DEFAULTS.dataDir,
    maxUploadMb: numberOption(env.POOF_MAX_UPLOAD_MB, DEFAULTS.maxUploadMb, "POOF_MAX_UPLOAD_MB", { allowZero: false }),
    ttlHours: numberOption(env.POOF_TTL_HOURS, DEFAULTS.ttlHours, "POOF_TTL_HOURS"),
    token: env.POOF_TOKEN || undefined,
    sandbox: booleanOption(env.POOF_SANDBOX, DEFAULTS.sandbox),
    instanceId: env.POOF_INSTANCE_ID || undefined,
  };
  const flags = new Map([
    ["--port", ["port", (v) => numberOption(v, undefined, "--port")]],
    ["--host", ["host", String]],
    ["--data-dir", ["dataDir", String]],
    ["--max-upload-mb", ["maxUploadMb", (v) => numberOption(v, undefined, "--max-upload-mb", { allowZero: false })]],
    ["--ttl-hours", ["ttlHours", (v) => numberOption(v, undefined, "--ttl-hours")]],
    ["--token", ["token", String]],
    ["--sandbox", ["sandbox", (v) => booleanOption(v, DEFAULTS.sandbox)]],
  ]);
  for (let i = 0; i < argv.length; i += 1) {
    const entry = flags.get(argv[i]);
    if (!entry || i + 1 >= argv.length) throw new Error(`Unknown or incomplete option: ${argv[i]}`);
    const [key, parse] = entry;
    config[key] = parse(argv[++i]);
  }
  if (!Number.isInteger(config.port) || config.port > 65535) throw new Error(`Invalid port: ${config.port}`);
  config.dataDir = path.resolve(config.dataDir);
  return config;
}

function httpError(status, message) {
  const error = new Error(message);
  error.status = status;
  return error;
}

function safeRelativeName(name) {
  if (!name || name.includes("\0") || /^[\\/]/.test(name) || /^[a-zA-Z]:[\\/]/.test(name)) return null;
  const slashName = name.replaceAll("\\", "/");
  const parts = slashName.split("/").filter((part) => part !== "" && part !== ".");
  if (parts.length === 0 || parts.some((part) => part === "..")) return null;
  return parts.join("/");
}

function isNonFile(entry) {
  const unixMode = (entry.attr >>> 16) & 0xffff;
  const type = unixMode & 0xf000;
  return type !== 0 && type !== 0x8000;
}

function zipFiles(buffer, expandedLimit) {
  let zip;
  try {
    zip = new AdmZip(buffer);
  } catch {
    throw httpError(400, "Invalid zip archive");
  }
  const files = [];
  let total = 0;
  let scanned = 0;
  for (const entry of zip.getEntries()) {
    if (++scanned > 5000) throw httpError(413, "Too many files");
    if (entry.isDirectory || isNonFile(entry)) continue;
    const name = safeRelativeName(entry.entryName);
    if (!name) continue;
    if (files.length >= 2000) throw httpError(413, "Too many files");
    const declaredSize = Number(entry.header?.size || 0);
    if (total + declaredSize > expandedLimit) throw httpError(413, "Uncompressed upload is too large");
    let data;
    try {
      data = entry.getData();
    } catch {
      throw httpError(400, "Invalid zip archive");
    }
    total += data.length;
    if (total > expandedLimit) throw httpError(413, "Uncompressed upload is too large");
    files.push({ name, data });
  }
  if (files.length === 0) throw httpError(400, "Zip contains no files");
  return unwrapSingleDir(files);
}

function unwrapSingleDir(files) {
  if (!files.some((file) => file.name === "index.html")) {
    const firstSlash = files[0].name.indexOf("/");
    if (firstSlash > 0) {
      const prefix = files[0].name.slice(0, firstSlash + 1);
      if (files.every((file) => file.name.startsWith(prefix))) {
        for (const file of files) file.name = file.name.slice(prefix.length);
      }
    }
  }
  return files;
}

function titleFrom(files) {
  const index = files.find((file) => file.name === "index.html");
  if (!index) return null;
  const match = index.data.toString("utf8").match(/<title\b[^>]*>([\s\S]*?)<\/title\s*>/i);
  return match ? match[1].replace(/\s+/g, " ").trim() || null : null;
}

function validateFileTree(files) {
  const names = new Set();
  const requiredDirectories = new Set();
  for (const file of files) {
    if (names.has(file.name) || requiredDirectories.has(file.name)) {
      throw httpError(400, "Upload contains conflicting file paths");
    }
    const parts = file.name.split("/");
    for (let i = 1; i < parts.length; i += 1) {
      const directory = parts.slice(0, i).join("/");
      if (names.has(directory)) throw httpError(400, "Upload contains conflicting file paths");
      requiredDirectories.add(directory);
    }
    names.add(file.name);
  }
}

async function reserveSite(sitesDir, metaDir) {
  for (;;) {
    const id = `poof-${crypto.randomBytes(6).toString("base64url").toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 8)}`;
    if (!SITE_ID_RE.test(id)) continue;
    const siteDir = path.join(sitesDir, id);
    try {
      await fsp.mkdir(siteDir);
      try {
        await fsp.access(path.join(metaDir, `${id}.json`));
        await fsp.rm(siteDir, { recursive: true, force: true });
        continue;
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
      return { id, siteDir };
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
    }
  }
}

async function storeUpload(files, config) {
  if (files.length === 0) throw httpError(400, "No files uploaded");
  validateFileTree(files);
  const { id, siteDir } = await reserveSite(config.sitesDir, config.metaDir);
  let wroteMetadata = false;
  try {
    for (const file of files) {
      const destination = path.join(siteDir, ...file.name.split("/"));
      await fsp.mkdir(path.dirname(destination), { recursive: true });
      await fsp.writeFile(destination, file.data, { flag: "wx" });
    }
    const createdAt = new Date().toISOString();
    const metadata = {
      id,
      createdAt,
      files: files.length,
      bytes: files.reduce((sum, file) => sum + file.data.length, 0),
      title: titleFrom(files),
    };
    await fsp.writeFile(path.join(config.metaDir, `${id}.json`), JSON.stringify(metadata), { flag: "wx" });
    wroteMetadata = true;
    return metadata;
  } catch (error) {
    await fsp.rm(siteDir, { recursive: true, force: true });
    if (wroteMetadata) await fsp.rm(path.join(config.metaDir, `${id}.json`), { force: true });
    throw error;
  }
}

function expiresAt(metadata, ttlHours) {
  if (metadata.claimed || ttlHours <= 0) return null;
  return new Date(Date.parse(metadata.createdAt) + ttlHours * 3_600_000).toISOString();
}

export function isExpired(metadata, ttlHours, now = Date.now()) {
  return !metadata.claimed && ttlHours > 0 && Date.parse(metadata.createdAt) + ttlHours * 3_600_000 <= now;
}

function siteUrl(req, id) {
  const proto = (req.get("x-forwarded-proto") || "http").split(",", 1)[0].trim();
  return `${proto}://${req.get("host") || "localhost"}/${id}/`;
}

function uploadHelpText(base, config) {
  const authLine = config.token
    ? "\nAuth is ON: add  -H 'Authorization: Bearer <token>'  to every /api request.\n"
    : "";
  const ttlLine = config.ttlHours > 0
    ? `Sites expire after ${config.ttlHours} hours.`
    : "Sites are kept forever.";
  return `poof — drop a folder, get a link
=================================

POST your site to ${base}/api/upload and the JSON response contains its live URL.

Raw zip body (simplest):
  curl --data-binary @site.zip -H 'Content-Type: application/zip' ${base}/api/upload

Multipart zip, or a single HTML file:
  curl -F 'file=@site.zip' ${base}/api/upload
  curl -F 'file=@index.html' ${base}/api/upload

Folder upload (repeat 'files'; each part's filename is the file's path inside the folder):
  curl -F 'files=@site/index.html;filename=index.html' \\
       -F 'files=@site/assets/app.js;filename=assets/app.js' \\
       ${base}/api/upload

Response (201):
  {"id":"poof-a1b2c3d4","url":"${base}/poof-a1b2c3d4/","files":12,"bytes":34567,"expiresAt":"2026-01-02T00:00:00.000Z"}
${authLine}
${ttlLine} Limits: ${config.maxUploadMb} MB per upload (see GET /api/config).
More: GET /api/sites (list), DELETE /api/sites/:id (remove), GET /healthz.
`;
}

function auth(config) {
  return (req, res, next) => {
    if (!config.token || req.get("authorization") === `Bearer ${config.token}`) return next();
    return res.status(401).json({ error: "Unauthorized" });
  };
}

function siteNotFound(res) {
  res.status(404).type("html").send("<!doctype html><style>body{font:16px system-ui;margin:3rem;color:#333}h1{font-size:1.5rem}</style><h1>404 — site or file not found</h1>");
}

export async function sweepExpired(config) {
  if (config.ttlHours <= 0) return;
  let names = [];
  try {
    names = await fsp.readdir(config.metaDir);
  } catch {
    return;
  }
  const now = Date.now();
  await Promise.all(names.filter((name) => SITE_ID_RE.test(path.basename(name, ".json")) && name.endsWith(".json")).map(async (name) => {
    try {
      const metadata = JSON.parse(await fsp.readFile(path.join(config.metaDir, name), "utf8"));
      if (!isExpired(metadata, config.ttlHours, now)) return;
      const id = path.basename(name, ".json");
      await fsp.rm(path.join(config.sitesDir, id), { recursive: true, force: true });
      await fsp.rm(path.join(config.metaDir, name), { force: true });
    } catch {
      // A damaged metadata file is ignored; it must not stop the sweep.
    }
  }));
}

export function createApp(options = {}) {
  const base = {
    ...DEFAULTS,
    ...options,
  };
  const config = {
    ...base,
    dataDir: path.resolve(base.dataDir),
    maxUploadBytes: Math.floor(base.maxUploadMb * 1024 * 1024),
  };
  config.sitesDir = path.join(config.dataDir, "sites");
  config.metaDir = path.join(config.dataDir, "meta");
  fs.mkdirSync(config.sitesDir, { recursive: true });
  fs.mkdirSync(config.metaDir, { recursive: true });

  const app = express();
  app.disable("x-powered-by");
  const multipart = multer({
    storage: multer.memoryStorage(),
    preservePath: true,
    limits: { fileSize: config.maxUploadBytes, files: 2000, parts: 2001, fields: 20, fieldSize: 64 * 1024 },
  }).fields([{ name: "file", maxCount: 1 }, { name: "files", maxCount: 2000 }]);

  app.get("/healthz", (req, res) => {
    if (config.instanceId) res.set("X-Poof-Instance", config.instanceId);
    res.json({ ok: true });
  });
  app.get("/api/config", (req, res) => res.json({ ttlHours: config.ttlHours, maxUploadMb: config.maxUploadMb }));

  app.post("/api/upload", auth(config), (req, res, next) => {
    // Bound total buffering up front: multer's per-file limit alone would let
    // many parts sum to far more than the configured cap.
    const declaredLength = Number(req.get("content-length"));
    if (!Number.isFinite(declaredLength)) return next(httpError(411, "Content-Length is required"));
    if (declaredLength > config.maxUploadBytes + 2 * 1024 * 1024) return next(httpError(413, "Upload is too large"));
    const contentType = (req.get("content-type") || "").split(";", 1)[0].trim().toLowerCase();
    const isRaw = ZIP_TYPES.has(contentType) || contentType === "application/octet-stream";
    if (isRaw) {
      return express.raw({ type: () => true, limit: config.maxUploadBytes })(req, res, (error) => {
        if (error) return next(error);
        if (contentType === "application/octet-stream" && !(req.body?.[0] === 0x50 && req.body?.[1] === 0x4b)) {
          return next(httpError(400, "Unsupported upload payload"));
        }
        req.uploadKind = "raw";
        return next();
      });
    }
    if (contentType === "multipart/form-data") {
      return multipart(req, res, (error) => {
        if (error) return next(error);
        req.uploadKind = "multipart";
        return next();
      });
    }
    return next(httpError(400, "Unsupported upload payload"));
  }, async (req, res, next) => {
    try {
      let files;
      if (req.uploadKind === "raw") {
        if (!req.body?.length) throw httpError(400, "No upload payload");
        files = zipFiles(req.body, config.maxUploadBytes * 5);
      } else {
        const single = req.files?.file?.[0];
        const folder = req.files?.files;
        if (single && folder?.length) throw httpError(400, "Use either file or files, not both");
        if (single) {
          if (ZIP_RE.test(single.originalname)) files = zipFiles(single.buffer, config.maxUploadBytes * 5);
          else if (HTML_RE.test(single.originalname)) files = [{ name: "index.html", data: single.buffer }];
          else throw httpError(400, "Single file must be a zip or HTML file");
        } else if (folder?.length) {
          if (folder.length > 2000) throw httpError(413, "Too many files");
          let total = 0;
          files = folder.map((file) => {
            const name = safeRelativeName(file.originalname);
            if (!name) throw httpError(400, "Folder upload contains an unsafe path");
            total += file.buffer.length;
            if (total > config.maxUploadBytes) throw httpError(413, "Upload is too large");
            return { name, data: file.buffer };
          });
          files = unwrapSingleDir(files);
        } else {
          throw httpError(400, "No files uploaded");
        }
      }
      const metadata = await storeUpload(files, config);
      res.status(201).json({
        id: metadata.id,
        url: siteUrl(req, metadata.id),
        files: metadata.files,
        bytes: metadata.bytes,
        expiresAt: expiresAt(metadata, config.ttlHours),
        claimed: false,
      });
    } catch (error) {
      next(error);
    }
  });

  app.get("/api/sites", auth(config), async (req, res, next) => {
    try {
      const names = await fsp.readdir(config.metaDir);
      const metadata = (await Promise.all(names.filter((name) => /^poof-[a-z0-9]{8}\.json$/.test(name)).map(async (name) => {
        try {
          return JSON.parse(await fsp.readFile(path.join(config.metaDir, name), "utf8"));
        } catch {
          return null;
        }
      }))).filter((site) => site && !isExpired(site, config.ttlHours)).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
      res.json({ sites: metadata.map((site) => ({
        ...site,
        url: siteUrl(req, site.id),
        expiresAt: expiresAt(site, config.ttlHours),
        claimed: !!site.claimed,
      })) });
    } catch (error) {
      next(error);
    }
  });

  app.delete("/api/sites/:id", auth(config), async (req, res, next) => {
    try {
      if (!SITE_ID_RE.test(req.params.id)) return res.status(404).json({ error: "Site not found" });
      const metadataPath = path.join(config.metaDir, `${req.params.id}.json`);
      try {
        await fsp.access(metadataPath);
      } catch {
        return res.status(404).json({ error: "Site not found" });
      }
      await fsp.rm(path.join(config.sitesDir, req.params.id), { recursive: true, force: true });
      await fsp.rm(metadataPath, { force: true });
      return res.status(204).end();
    } catch (error) {
      return next(error);
    }
  });

  app.post("/api/sites/:id/claim", auth(config), async (req, res, next) => {
    try {
      if (!SITE_ID_RE.test(req.params.id)) return res.status(404).json({ error: "Site not found" });
      const metadataPath = path.join(config.metaDir, `${req.params.id}.json`);
      let metadata;
      try {
        metadata = JSON.parse(await fsp.readFile(metadataPath, "utf8"));
      } catch {
        return res.status(404).json({ error: "Site not found" });
      }
      metadata.claimed = true;
      metadata.claimedAt = new Date().toISOString();
      await fsp.writeFile(metadataPath, JSON.stringify(metadata));
      return res.status(200).json({ id: metadata.id, claimed: true });
    } catch (error) {
      return next(error);
    }
  });

  app.delete("/api/sites/:id/claim", auth(config), async (req, res, next) => {
    try {
      if (!SITE_ID_RE.test(req.params.id)) return res.status(404).json({ error: "Site not found" });
      const metadataPath = path.join(config.metaDir, `${req.params.id}.json`);
      let metadata;
      try {
        metadata = JSON.parse(await fsp.readFile(metadataPath, "utf8"));
      } catch {
        return res.status(404).json({ error: "Site not found" });
      }
      delete metadata.claimed;
      delete metadata.claimedAt;
      await fsp.writeFile(metadataPath, JSON.stringify(metadata));
      return res.status(200).json({ id: metadata.id, claimed: false, expiresAt: expiresAt(metadata, config.ttlHours) });
    } catch (error) {
      return next(error);
    }
  });

  app.get(/^\/(poof-[a-z0-9]{8})$/, async (req, res) => {
    try {
      const stat = await fsp.stat(path.join(config.sitesDir, req.params[0]));
      if (!stat.isDirectory()) return siteNotFound(res);
      return res.redirect(301, `/${req.params[0]}/`);
    } catch {
      return siteNotFound(res);
    }
  });
  app.get(/^\/(poof-[a-z0-9]{8})\/(.*)$/, async (req, res, next) => {
    try {
      const id = req.params[0];
      const relative = req.params[1] || "";
      const safe = relative === "" ? "index.html" : safeRelativeName(relative);
      if (!safe) return siteNotFound(res);
      let target = path.resolve(config.sitesDir, id, ...safe.split("/"));
      const root = path.resolve(config.sitesDir, id);
      if (target !== root && !target.startsWith(`${root}${path.sep}`)) return siteNotFound(res);
      let stat;
      try {
        stat = await fsp.stat(target);
        if (stat.isDirectory()) {
          target = path.join(target, "index.html");
          stat = await fsp.stat(target);
        }
        const [realRoot, realTarget] = await Promise.all([fsp.realpath(root), fsp.realpath(target)]);
        if (realTarget !== realRoot && !realTarget.startsWith(`${realRoot}${path.sep}`)) return siteNotFound(res);
        target = realTarget;
      } catch {
        return siteNotFound(res);
      }
      if (!stat.isFile()) return siteNotFound(res);
      // Uploaded content is untrusted and shares the app's origin. The CSP
      // sandbox gives each document an opaque origin so it cannot read the
      // admin UI's localStorage (upload token) or call the API with ambient
      // authority. Deliberately no allow-same-origin / allow-popups-to-escape-sandbox.
      // ACAO lets sandboxed (opaque-origin) pages still fetch() their own assets.
      res.set("Access-Control-Allow-Origin", "*");
      if (config.sandbox) {
        res.set("Content-Security-Policy", "sandbox allow-scripts allow-forms allow-popups allow-modals allow-downloads allow-pointer-lock");
      }
      res.set("Cache-Control", HTML_RE.test(target) ? "no-cache" : "public, max-age=300");
      return res.sendFile(target, (error) => {
        if (error && !res.headersSent) next(error);
      });
    } catch (error) {
      return next(error);
    }
  });
  app.use(/^\/poof-[^/]*(?:\/|$)/, (req, res) => siteNotFound(res));

  const publicDir = path.resolve("public");
  app.get("/manage", (req, res) => res.sendFile(path.join(publicDir, "manage.html"), (error) => {
    if (error && !res.headersSent) siteNotFound(res);
  }));

  // curl/agent clients get plain-text upload instructions at the root; browsers
  // (Accept includes text/html and no CLI user-agent) fall through to the UI.
  const CLI_UA_RE = /\b(curl|wget|httpie|python-requests|python-urllib|go-http-client|okhttp|node-fetch|undici|axios|libwww)\b/i;
  app.get("/", (req, res, next) => {
    const wantsHtml = (req.get("accept") || "").includes("text/html");
    if (wantsHtml && !CLI_UA_RE.test(req.get("user-agent") || "")) return next();
    const base = siteUrl(req, "").replace(/\/+$/, "");
    res.type("text/plain").send(uploadHelpText(base, config));
  });
  if (fs.existsSync(publicDir)) app.use(express.static(publicDir));

  app.use(/^\/api(?:\/|$)/, (req, res) => res.status(404).json({ error: "Not found" }));
  app.use((req, res) => siteNotFound(res));
  app.use((error, req, res, next) => {
    if (res.headersSent) return next(error);
    let status = error.status || error.statusCode || 500;
    if (error instanceof multer.MulterError) {
      status = ["LIMIT_FILE_SIZE", "LIMIT_FILE_COUNT", "LIMIT_PART_COUNT"].includes(error.code) ? 413 : 400;
    }
    if (status === 413 || error.type === "entity.too.large") return res.status(413).json({ error: "Upload is too large" });
    if (status < 400 || status > 599) status = 500;
    return res.status(status).json({ error: status === 500 ? "Internal server error" : error.message });
  });

  if (config.ttlHours > 0) {
    sweepExpired(config);
    const timer = setInterval(() => sweepExpired(config), 15 * 60_000);
    timer.unref();
  }
  return app;
}

async function main() {
  const config = resolveConfig();
  const app = createApp(config);
  const server = app.listen(config.port, config.host, () => {
    const port = server.address().port;
    const suffix = port === 80 ? "" : `:${port}`;
    console.log(`poof running at http://localhost${suffix}/`);
    console.log(`data: ${config.dataDir}`);
    console.log(`auth: ${config.token ? "on" : "off"}`);
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
