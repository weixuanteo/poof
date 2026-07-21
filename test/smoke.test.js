import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import AdmZip from "adm-zip";

import { createApp, isExpired, resolveConfig, sweepExpired } from "../server.js";

let baseUrl;
let dataDir;
let server;

function zipBuffer(entries) {
  const zip = new AdmZip();
  for (const [name, contents] of Object.entries(entries)) {
    zip.addFile(name, Buffer.from(contents));
  }
  return zip.toBuffer();
}

function zipSlipBuffer() {
  const zip = zipBuffer({
    "xx/escaped.html": "escaped",
    "index.html": "<h1>safe</h1>",
  });
  const placeholder = Buffer.from("xx/escaped.html");
  const unsafeName = Buffer.from("../escaped.html");
  let offset = 0;
  let replacements = 0;
  while ((offset = zip.indexOf(placeholder, offset)) !== -1) {
    unsafeName.copy(zip, offset);
    offset += unsafeName.length;
    replacements += 1;
  }
  assert.equal(replacements, 2);
  return zip;
}

async function upload(body, headers) {
  return fetch(`${baseUrl}/api/upload`, { method: "POST", body, headers });
}

async function listen(app) {
  const running = app.listen(0, "127.0.0.1");
  await new Promise((resolve, reject) => {
    running.once("listening", resolve);
    running.once("error", reject);
  });
  return { server: running, baseUrl: `http://127.0.0.1:${running.address().port}` };
}

async function close(running) {
  await new Promise((resolve, reject) => running.close((error) => error ? reject(error) : resolve()));
}

before(async () => {
  dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "poof-test-"));
  const app = createApp({ dataDir, maxUploadMb: 2, ttlHours: 0 });
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve, reject) => {
    server.once("listening", resolve);
    server.once("error", reject);
  });
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  if (server) await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  if (dataDir) await fs.rm(dataDir, { recursive: true, force: true });
});

test("health check", async () => {
  const response = await fetch(`${baseUrl}/healthz`);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true });
});

test("root serves plain-text upload instructions to CLI clients, HTML to browsers", async () => {
  const cli = await fetch(`${baseUrl}/`, { headers: { "user-agent": "curl/8.6.0", accept: "*/*" } });
  assert.equal(cli.status, 200);
  assert.match(cli.headers.get("content-type"), /text\/plain/);
  const text = await cli.text();
  assert.match(text, /POST your site to .*\/api\/upload/);
  assert.match(text, /--data-binary @site\.zip/);
  assert.match(text, /files=@site\/assets\/app\.js;filename=assets\/app\.js/);

  const browser = await fetch(`${baseUrl}/`, {
    headers: {
      "user-agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36",
      accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    },
  });
  assert.equal(browser.status, 200);
  assert.match(browser.headers.get("content-type"), /text\/html/);
  assert.match(await browser.text(), /id="dropzone"/);
});

test("resolveConfig defaults to a 24-hour TTL and accepts zero", () => {
  assert.equal(resolveConfig([], {}).ttlHours, 24);
  assert.equal(resolveConfig([], { POOF_TTL_HOURS: "0" }).ttlHours, 0);
});

test("public config exposes resolved visitor-facing limits", async () => {
  const response = await fetch(`${baseUrl}/api/config`);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ttlHours: 0, maxUploadMb: 2 });
});

test("site listing requires the configured bearer token", async () => {
  const authDataDir = await fs.mkdtemp(path.join(os.tmpdir(), "poof-auth-test-"));
  const running = await listen(createApp({ dataDir: authDataDir, maxUploadMb: 2, ttlHours: 0, token: "secret" }));
  try {
    const configResponse = await fetch(`${running.baseUrl}/api/config`);
    assert.equal(configResponse.status, 200);
    assert.deepEqual(await configResponse.json(), { ttlHours: 0, maxUploadMb: 2 });
    assert.equal((await fetch(`${running.baseUrl}/api/sites`)).status, 401);
    const response = await fetch(`${running.baseUrl}/api/sites`, { headers: { authorization: "Bearer secret" } });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { sites: [] });
  } finally {
    await close(running.server);
    await fs.rm(authDataDir, { recursive: true, force: true });
  }
});

test("expired sites are hidden, swept from disk, and no longer served", async () => {
  const expiryDataDir = await fs.mkdtemp(path.join(os.tmpdir(), "poof-expiry-test-"));
  const ttlHours = 0.001;
  const running = await listen(createApp({ dataDir: expiryDataDir, maxUploadMb: 2, ttlHours }));
  try {
    const response = await fetch(`${running.baseUrl}/api/upload`, {
      method: "POST",
      body: zipBuffer({ "index.html": "<h1>expired</h1>" }),
      headers: { "content-type": "application/zip" },
    });
    assert.equal(response.status, 201);
    const { id } = await response.json();
    const metadataPath = path.join(expiryDataDir, "meta", `${id}.json`);
    const metadata = JSON.parse(await fs.readFile(metadataPath, "utf8"));
    metadata.createdAt = new Date(Date.now() - 60_000).toISOString();
    await fs.writeFile(metadataPath, JSON.stringify(metadata));

    const listing = await fetch(`${running.baseUrl}/api/sites`);
    assert.deepEqual(await listing.json(), { sites: [] });

    await sweepExpired({
      ttlHours,
      sitesDir: path.join(expiryDataDir, "sites"),
      metaDir: path.join(expiryDataDir, "meta"),
    });
    await assert.rejects(fs.access(metadataPath), { code: "ENOENT" });
    await assert.rejects(fs.access(path.join(expiryDataDir, "sites", id)), { code: "ENOENT" });
    assert.equal((await fetch(`${running.baseUrl}/${id}/`)).status, 404);
  } finally {
    await close(running.server);
    await fs.rm(expiryDataDir, { recursive: true, force: true });
  }
});

test("isExpired treats claimed sites as never expiring", () => {
  const createdAt = new Date(Date.now() - 60_000).toISOString();
  assert.equal(isExpired({ createdAt }, 0.001), true);
  assert.equal(isExpired({ createdAt, claimed: true }, 0.001), false);
  assert.equal(isExpired({ createdAt }, 0), false);
});

test("claimed sites survive expiry until unclaimed", async () => {
  const claimDataDir = await fs.mkdtemp(path.join(os.tmpdir(), "poof-claim-test-"));
  const ttlHours = 0.001;
  const running = await listen(createApp({ dataDir: claimDataDir, maxUploadMb: 2, ttlHours }));
  try {
    const missing = await fetch(`${running.baseUrl}/api/sites/poof-00000000/claim`, { method: "POST" });
    assert.equal(missing.status, 404);
    assert.deepEqual(await missing.json(), { error: "Site not found" });

    const uploadResponse = await fetch(`${running.baseUrl}/api/upload`, {
      method: "POST",
      body: zipBuffer({ "index.html": "<h1>claimed</h1>" }),
      headers: { "content-type": "application/zip" },
    });
    assert.equal(uploadResponse.status, 201);
    const uploaded = await uploadResponse.json();
    assert.equal(uploaded.claimed, false);
    const { id } = uploaded;

    const claim = await fetch(`${running.baseUrl}/api/sites/${id}/claim`, { method: "POST" });
    assert.equal(claim.status, 200);
    assert.deepEqual(await claim.json(), { id, claimed: true });

    const metadataPath = path.join(claimDataDir, "meta", `${id}.json`);
    const metadata = JSON.parse(await fs.readFile(metadataPath, "utf8"));
    assert.equal(metadata.claimed, true);
    assert.ok(metadata.claimedAt);
    metadata.createdAt = new Date(Date.now() - 60_000).toISOString();
    await fs.writeFile(metadataPath, JSON.stringify(metadata));

    const listing = await (await fetch(`${running.baseUrl}/api/sites`)).json();
    assert.equal(listing.sites.length, 1);
    assert.equal(listing.sites[0].claimed, true);
    assert.equal(listing.sites[0].expiresAt, null);

    await sweepExpired({
      ttlHours,
      sitesDir: path.join(claimDataDir, "sites"),
      metaDir: path.join(claimDataDir, "meta"),
    });
    assert.equal((await fetch(`${running.baseUrl}/${id}/`)).status, 200);

    const unclaim = await fetch(`${running.baseUrl}/api/sites/${id}/claim`, { method: "DELETE" });
    assert.equal(unclaim.status, 200);
    const unclaimed = await unclaim.json();
    assert.equal(unclaimed.id, id);
    assert.equal(unclaimed.claimed, false);
    assert.match(unclaimed.expiresAt, /^\d{4}-\d{2}-\d{2}T/);
    const rewritten = JSON.parse(await fs.readFile(metadataPath, "utf8"));
    assert.ok(!("claimed" in rewritten));
    assert.ok(!("claimedAt" in rewritten));

    assert.deepEqual(await (await fetch(`${running.baseUrl}/api/sites`)).json(), { sites: [] });
    const missingUnclaim = await fetch(`${running.baseUrl}/api/sites/poof-00000000/claim`, { method: "DELETE" });
    assert.equal(missingUnclaim.status, 404);
  } finally {
    await close(running.server);
    await fs.rm(claimDataDir, { recursive: true, force: true });
  }
});

test("upload and site lifecycle", async (t) => {
  const createdIds = [];

  await t.test("multipart zip upload unwraps a directory and serves its page", async () => {
    const form = new FormData();
    form.append("file", new Blob([zipBuffer({
      "demo/index.html": "<!doctype html><title>Zip site</title><h1>multipart zip</h1>",
      "demo/assets/app.js": "window.loaded = true;",
    })], { type: "application/zip" }), "demo.zip");
    const response = await upload(form);
    assert.equal(response.status, 201);
    const result = await response.json();
    assert.match(result.id, /^poof-[a-z0-9]{8}$/);
    assert.equal(result.files, 2);
    assert.equal(result.expiresAt, null);
    createdIds.push(result.id);

    const redirect = await fetch(`${baseUrl}/${result.id}`, { redirect: "manual" });
    assert.equal(redirect.status, 301);
    assert.equal(redirect.headers.get("location"), `/${result.id}/`);

    const page = await fetch(`${baseUrl}/${result.id}/`);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /multipart zip/);
    assert.equal(page.headers.get("cache-control"), "no-cache");

    const asset = await fetch(`${baseUrl}/${result.id}/assets/app.js`);
    assert.equal(asset.status, 200);
    assert.equal(asset.headers.get("cache-control"), "public, max-age=300");
  });

  await t.test("raw zip body upload", async () => {
    const response = await upload(zipBuffer({ "index.html": "<h1>raw zip</h1>" }), {
      "content-type": "application/zip",
    });
    assert.equal(response.status, 201);
    const result = await response.json();
    createdIds.push(result.id);
    const page = await fetch(result.url);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /raw zip/);
  });

  await t.test("octet-stream zip magic is detected", async () => {
    const response = await upload(zipBuffer({ "index.html": "<h1>octets</h1>" }), {
      "content-type": "application/octet-stream",
    });
    assert.equal(response.status, 201);
    createdIds.push((await response.json()).id);
  });

  await t.test("zip-slip paths are skipped and never escape storage", async () => {
    const response = await upload(zipSlipBuffer(), { "content-type": "application/zip" });
    assert.equal(response.status, 201);
    const result = await response.json();
    createdIds.push(result.id);
    assert.equal(result.files, 1);

    const dataEntries = await fs.readdir(dataDir, { recursive: true });
    assert.ok(!dataEntries.some((entry) => path.basename(entry) === "escaped.html"));

    const siteEntries = await fs.readdir(path.join(dataDir, "sites", result.id), { recursive: true });
    assert.deepEqual(siteEntries, ["index.html"]);
  });

  await t.test("single HTML upload is stored as index.html", async () => {
    const form = new FormData();
    form.append("file", new Blob(["<!doctype html><title>Single</title><h1>single html</h1>"], { type: "text/html" }), "landing.htm");
    const response = await upload(form);
    assert.equal(response.status, 201);
    const result = await response.json();
    createdIds.push(result.id);
    assert.equal(result.files, 1);
    assert.match(await (await fetch(result.url)).text(), /single html/);
  });

  await t.test("repeated files field recreates a folder tree", async () => {
    const form = new FormData();
    form.append("files", new Blob(["<!doctype html><h1>folder upload</h1>"]), "index.html");
    form.append("files", new Blob(["body { color: teal; }"]), "assets/site.css");
    const response = await upload(form);
    assert.equal(response.status, 201);
    const result = await response.json();
    createdIds.push(result.id);
    assert.equal(result.files, 2);
    assert.match(await (await fetch(`${baseUrl}/${result.id}/`)).text(), /folder upload/);
    assert.match(await (await fetch(`${baseUrl}/${result.id}/assets/site.css`)).text(), /teal/);
  });

  await t.test("folder upload wrapped in one top-level directory is unwrapped", async () => {
    const form = new FormData();
    form.append("files", new Blob(["<!doctype html><h1>wrapped folder</h1>"]), "mysite/index.html");
    form.append("files", new Blob(["console.log('hi')"]), "mysite/assets/app.js");
    const response = await upload(form);
    assert.equal(response.status, 201);
    const result = await response.json();
    createdIds.push(result.id);
    assert.match(await (await fetch(`${baseUrl}/${result.id}/`)).text(), /wrapped folder/);
    assert.equal((await fetch(`${baseUrl}/${result.id}/assets/app.js`)).status, 200);
  });

  await t.test("list is newest first and includes scraped metadata", async () => {
    const response = await fetch(`${baseUrl}/api/sites`);
    assert.equal(response.status, 200);
    const { sites } = await response.json();
    assert.ok(sites.length >= createdIds.length);
    assert.deepEqual([...sites].sort((a, b) => b.createdAt.localeCompare(a.createdAt)), sites);
    const single = sites.find((site) => site.title === "Single");
    assert.ok(single);
    assert.match(single.url, new RegExp(`${single.id}/$`));
  });

  await t.test("served sites are sandboxed to an opaque origin", async () => {
    const id = createdIds[1];
    const page = await fetch(`${baseUrl}/${id}/`);
    assert.equal(page.status, 200);
    assert.match(page.headers.get("content-security-policy"), /^sandbox /);
    assert.ok(!page.headers.get("content-security-policy").includes("allow-same-origin"));
    assert.equal(page.headers.get("access-control-allow-origin"), "*");
  });

  await t.test("multipart bodies above the configured cap are rejected early", async () => {
    const form = new FormData();
    form.append("files", new Blob([Buffer.alloc(3 * 1024 * 1024)]), "big-a.bin");
    form.append("files", new Blob([Buffer.alloc(3 * 1024 * 1024)]), "big-b.bin");
    const response = await upload(form);
    assert.equal(response.status, 413);
    assert.deepEqual(await response.json(), { error: "Upload is too large" });
  });

  await t.test("delete removes a site and subsequent fetch is 404", async () => {
    const id = createdIds[0];
    const response = await fetch(`${baseUrl}/api/sites/${id}`, { method: "DELETE" });
    assert.equal(response.status, 204);
    const page = await fetch(`${baseUrl}/${id}/`);
    assert.equal(page.status, 404);
    assert.match(await page.text(), /404/);
    const again = await fetch(`${baseUrl}/api/sites/${id}`, { method: "DELETE" });
    assert.equal(again.status, 404);
  });
});
