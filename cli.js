#!/usr/bin/env node

import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

import { resolveConfig } from "./server.js";

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.join(ROOT, "server.js");
const CONFIG_ENV = [
  "PORT",
  "HOST",
  "POOF_DATA_DIR",
  "POOF_MAX_UPLOAD_MB",
  "POOF_TTL_HOURS",
  "POOF_TOKEN",
  "POOF_SANDBOX",
];

function statePaths(env = process.env) {
  const dir = path.resolve(env.POOF_STATE_DIR || path.join(os.homedir(), ".poof"));
  return {
    dir,
    stateFile: path.join(dir, "server.json"),
    logFile: path.join(dir, "server.log"),
  };
}

async function ensureStateDir(paths) {
  await fsp.mkdir(paths.dir, { recursive: true, mode: 0o700 });
  await fsp.chmod(paths.dir, 0o700).catch(() => {});
}

async function readState(paths) {
  try {
    const state = JSON.parse(await fsp.readFile(paths.stateFile, "utf8"));
    if (!Number.isInteger(state.pid) || !state.instanceId || !state.url) return null;
    return state;
  } catch (error) {
    if (error.code === "ENOENT" || error instanceof SyntaxError) return null;
    throw error;
  }
}

async function writeState(paths, state) {
  await ensureStateDir(paths);
  const temporary = `${paths.stateFile}.${process.pid}.tmp`;
  await fsp.writeFile(temporary, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  await fsp.rename(temporary, paths.stateFile);
}

async function removeState(paths, expectedInstanceId) {
  if (expectedInstanceId) {
    const current = await readState(paths);
    if (current?.instanceId !== expectedInstanceId) return;
  }
  await fsp.rm(paths.stateFile, { force: true });
}

function pidIsAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}

async function health(state, timeout = 1_500) {
  try {
    const response = await fetch(`${state.url}/healthz`, {
      signal: AbortSignal.timeout(timeout),
      headers: { accept: "application/json" },
    });
    const body = await response.json();
    return {
      healthy: response.ok && body?.ok === true,
      owned: response.headers.get("x-poof-instance") === state.instanceId,
    };
  } catch {
    return { healthy: false, owned: false };
  }
}

function healthUrl(config) {
  let host = config.host;
  if (!host || host === "0.0.0.0" || host === "::") host = "127.0.0.1";
  if (host.includes(":")) host = `[${host}]`;
  return `http://${host}${config.port === 80 ? "" : `:${config.port}`}`;
}

function savedEnvironment(env) {
  return Object.fromEntries(CONFIG_ENV.flatMap((name) => env[name] === undefined ? [] : [[name, env[name]]]));
}

async function waitForStart(state, child, timeout = 8_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (child.exitCode !== null || !pidIsAlive(state.pid)) return false;
    const check = await health(state, 500);
    if (check.healthy && check.owned) return true;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return false;
}

async function lastLogLines(logFile, count = 8) {
  try {
    const contents = await fsp.readFile(logFile, "utf8");
    return contents.trim().split("\n").slice(-count).join("\n");
  } catch {
    return "";
  }
}

async function start(args, { cwd = process.cwd(), env = process.env } = {}) {
  const paths = statePaths(process.env);
  const existing = await readState(paths);
  if (existing && pidIsAlive(existing.pid)) {
    const check = await health(existing);
    const condition = check.healthy && check.owned ? "running" : "running but unhealthy";
    console.error(`poof is already ${condition} (pid ${existing.pid})`);
    console.error(`Use 'poof restart' or 'poof stop' first.`);
    return 1;
  }
  if (existing) await removeState(paths, existing.instanceId);

  const childEnv = { ...env };
  const config = resolveConfig(args, childEnv);
  if (config.port === 0) throw new Error("Managed mode does not support --port 0");
  const instanceId = crypto.randomUUID();
  childEnv.POOF_INSTANCE_ID = instanceId;
  await ensureStateDir(paths);
  const logFd = fs.openSync(paths.logFile, "a", 0o600);
  const child = spawn(process.execPath, [SERVER, ...args], {
    cwd,
    env: childEnv,
    detached: true,
    stdio: ["ignore", logFd, logFd],
  });
  fs.closeSync(logFd);
  child.unref();

  const state = {
    version: 1,
    pid: child.pid,
    instanceId,
    url: healthUrl(config),
    args,
    cwd,
    env: savedEnvironment(childEnv),
    startedAt: new Date().toISOString(),
    logFile: paths.logFile,
  };
  await writeState(paths, state);

  if (await waitForStart(state, child)) {
    console.log(`poof started (pid ${state.pid})`);
    console.log(state.url);
    console.log(`logs: ${state.logFile}`);
    return 0;
  }

  await removeState(paths, instanceId);
  const output = await lastLogLines(paths.logFile);
  console.error("poof failed to start");
  if (output) console.error(output);
  return 1;
}

async function status() {
  const paths = statePaths();
  const state = await readState(paths);
  if (!state || !pidIsAlive(state.pid)) {
    if (state) await removeState(paths, state.instanceId);
    console.log("poof is not running");
    return 1;
  }
  const check = await health(state);
  if (check.healthy && check.owned) {
    console.log(`poof is running (pid ${state.pid})`);
    console.log(`${state.url}/healthz is healthy`);
    console.log(`started: ${state.startedAt}`);
    console.log(`logs: ${state.logFile}`);
    return 0;
  }
  console.log(`poof process is running but unhealthy (pid ${state.pid})`);
  console.log(`logs: ${state.logFile}`);
  return 1;
}

async function waitForExit(pid, timeout = 5_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (!pidIsAlive(pid)) return true;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return !pidIsAlive(pid);
}

async function stop({ quiet = false } = {}) {
  const paths = statePaths();
  const state = await readState(paths);
  if (!state || !pidIsAlive(state.pid)) {
    if (state) await removeState(paths, state.instanceId);
    if (!quiet) console.log("poof is not running");
    return { code: 0, state };
  }

  process.kill(state.pid, "SIGTERM");
  if (!(await waitForExit(state.pid))) {
    process.kill(state.pid, "SIGKILL");
    await waitForExit(state.pid, 1_000);
  }
  await removeState(paths, state.instanceId);
  if (!quiet) console.log(`poof stopped (pid ${state.pid})`);
  return { code: 0, state };
}

async function restart(args) {
  const paths = statePaths();
  const previous = await readState(paths);
  const result = await stop({ quiet: true });
  if (previous && result.state) console.log(`poof stopped (pid ${previous.pid})`);

  if (args.length > 0 || !previous) return start(args);
  const env = { ...process.env, ...previous.env };
  return start(previous.args || [], { cwd: previous.cwd || process.cwd(), env });
}

function help() {
  console.log(`poof — manage the static-site server

Usage:
  poof start [server options]  Start in the background
  poof status                  Check the process and HTTP health endpoint
  poof restart [server options] Restart, preserving the previous config by default
  poof stop                    Stop the background server
  poof help                    Show this help

Server options:
  --port PORT                  HTTP port (default: 80)
  --host HOST                  Bind address (default: 0.0.0.0)
  --data-dir PATH              Site storage directory (default: ./data)
  --max-upload-mb MB           Upload limit (default: 100)
  --ttl-hours HOURS            Site lifetime; 0 keeps forever (default: 24)
  --token TOKEN                Require a bearer token for management
  --sandbox BOOL               Sandbox uploaded pages (default: true)

Set POOF_STATE_DIR to change where process state and logs are kept.`);
}

async function main(argv = process.argv.slice(2)) {
  const [command = "help", ...args] = argv;
  if (command === "help" || command === "--help" || command === "-h") {
    help();
    return 0;
  }
  if (command === "start") return start(args);
  if (command === "status") {
    if (args.length) throw new Error("status does not accept server options");
    return status();
  }
  if (command === "stop") {
    if (args.length) throw new Error("stop does not accept server options");
    return (await stop()).code;
  }
  if (command === "restart") return restart(args);
  throw new Error(`Unknown command: ${command}\nRun 'poof help' for usage.`);
}

main().then((code) => {
  process.exitCode = code;
}).catch((error) => {
  console.error(`poof: ${error.message}`);
  process.exitCode = 1;
});
