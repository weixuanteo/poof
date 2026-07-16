import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { after, before, test } from "node:test";

const exec = promisify(execFile);
const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const cli = path.join(root, "cli.js");

let tempDir;
let env;
let port;

async function availablePort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const selected = server.address().port;
  await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  return selected;
}

async function run(...args) {
  return exec(process.execPath, [cli, ...args], { cwd: tempDir, env });
}

before(async () => {
  tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "poof-cli-test-"));
  port = await availablePort();
  env = {
    ...process.env,
    POOF_STATE_DIR: path.join(tempDir, "state"),
    POOF_DATA_DIR: path.join(tempDir, "data"),
  };
});

after(async () => {
  try {
    await run("stop");
  } catch {}
  await fs.rm(tempDir, { recursive: true, force: true });
});

test("CLI starts, checks, restarts, and stops a background server", async () => {
  const started = await run("start", "--port", String(port), "--host", "127.0.0.1");
  assert.match(started.stdout, /poof started \(pid \d+\)/);
  assert.match(started.stdout, new RegExp(`http://127\\.0\\.0\\.1:${port}`));

  const firstState = JSON.parse(await fs.readFile(path.join(env.POOF_STATE_DIR, "server.json"), "utf8"));
  const checked = await run("status");
  assert.match(checked.stdout, new RegExp(`poof is running \\(pid ${firstState.pid}\\)`));
  assert.match(checked.stdout, /healthz is healthy/);

  const restarted = await run("restart");
  assert.match(restarted.stdout, /poof stopped/);
  assert.match(restarted.stdout, /poof started/);
  const secondState = JSON.parse(await fs.readFile(path.join(env.POOF_STATE_DIR, "server.json"), "utf8"));
  assert.notEqual(secondState.pid, firstState.pid);
  assert.deepEqual(secondState.args, firstState.args);

  const stopped = await run("stop");
  assert.match(stopped.stdout, /poof stopped/);
  await assert.rejects(fs.access(path.join(env.POOF_STATE_DIR, "server.json")), { code: "ENOENT" });

  await assert.rejects(run("status"), (error) => {
    assert.equal(error.code, 1);
    assert.match(error.stdout, /poof is not running/);
    return true;
  });
});
