// Runner orchestrator: starts Xray + the relay + a Cloudflare Quick Tunnel,
// then publishes the resulting share links to the `config` branch so the
// GitHub Pages site (the repo's deploy address) always shows the live link.
//
//   node runner/start.mjs            start everything, heartbeat until killed
//   node runner/start.mjs --offline  mark the published config as offline
//
// No npm dependencies: Node built-ins only.

import { spawn, execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import dns from "node:dns";
import { Resolver } from "node:dns/promises";
import { fileURLToPath } from "node:url";
import { buildLinks } from "./links.mjs";
import { VLESS, VMESS } from "./routes.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const RUNTIME = path.join(process.env.RUNNER_TEMP || os.tmpdir(), "config-runner");
const LINKS_FILE = path.join(RUNTIME, "links.json");

const XRAY_BIN = process.env.XRAY_BIN || "xray";
const CLOUDFLARED_BIN = process.env.CLOUDFLARED_BIN || "cloudflared";
const RELAY_PORT = Number(process.env.RELAY_PORT || 8080);
const TAG = process.env.CONFIG_TAG || "GH-Runner";
const HEARTBEAT_SECONDS = Math.max(30, Number(process.env.HEARTBEAT_SECONDS || 120));
const DURATION_MINUTES = Number(process.env.DURATION_MINUTES || 330);
const PUBLISH = (process.env.PUBLISH ?? "true") !== "false";
const BRANCH = process.env.CONFIG_BRANCH || "config";
const BOT = ["-c", "user.name=github-actions[bot]", "-c", "user.email=41898282+github-actions[bot]@users.noreply.github.com"];

const log = message => console.log(`[runner] ${message}`);
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function git(args, cwd = ROOT) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function tryGit(args, cwd = ROOT) {
  try {
    return git(args, cwd);
  } catch {
    return null;
  }
}

// The temporary publisher repositories must use the same object format as
// the checked-out repository (which matches origin). GitHub rejects pushes
// between SHA-1 and SHA-256 repositories.
const GIT_OBJECT_FORMAT = git(["rev-parse", "--show-object-format"]);
if (!["sha1", "sha256"].includes(GIT_OBJECT_FORMAT)) {
  throw new Error(`unsupported Git object format: ${GIT_OBJECT_FORMAT}`);
}

// ---------------------------------------------------------------- publishing

/**
 * Publishes `state` as a single-commit orphan branch. A fresh repository is
 * used so the branch never accumulates history, and the credentials that
 * actions/checkout configured for this workspace are reused for the push.
 */
function publish(state, message) {
  if (!PUBLISH) {
    log("PUBLISH=false, skipping git publish");
    return;
  }

  const dir = path.join(RUNTIME, "publish");
  const remote = tryGit(["config", "--get", "remote.origin.url"]);
  if (!remote) throw new Error("no origin remote: run this inside a checkout");

  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  git(["init", `--object-format=${GIT_OBJECT_FORMAT}`, "-q", "-b", "publish", dir], ROOT);
  git(["remote", "add", "origin", remote], dir);
  const extraHeaders = tryGit(["config", "--get-all", "http.https://github.com/.extraheader"]);
  for (const header of (extraHeaders || "").split("\n").filter(Boolean)) {
    git(["config", "--add", "http.https://github.com/.extraheader", header], dir);
  }

  fs.writeFileSync(path.join(dir, "config.json"), `${JSON.stringify(state, null, 2)}\n`);
  fs.writeFileSync(path.join(dir, "sub.txt"), `${state.subscription}\n`);
  git(["add", "--", "config.json", "sub.txt"], dir);
  git([...BOT, "commit", "-q", "-m", message], dir);
  git(["push", "--force", "--quiet", "origin", `HEAD:refs/heads/${BRANCH}`], dir);
  log(`published ${state.status} state to origin/${BRANCH}`);
}

/** Marks the currently published config as offline without losing its links. */
function publishOffline() {
  if (!PUBLISH) return;
  const dir = path.join(RUNTIME, "offline");
  const remote = tryGit(["config", "--get", "remote.origin.url"]);
  if (!remote) return;

  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  git(["init", `--object-format=${GIT_OBJECT_FORMAT}`, "-q", "-b", "publish", dir], ROOT);
  git(["remote", "add", "origin", remote], dir);
  const extraHeaders = tryGit(["config", "--get-all", "http.https://github.com/.extraheader"]);
  for (const header of (extraHeaders || "").split("\n").filter(Boolean)) {
    git(["config", "--add", "http.https://github.com/.extraheader", header], dir);
  }

  if (tryGit(["fetch", "--depth=1", "origin", BRANCH], dir) === null) {
    log(`origin/${BRANCH} does not exist yet, nothing to mark offline`);
    return;
  }
  git(["checkout", "-q", "FETCH_HEAD"], dir);

  const file = path.join(dir, "config.json");
  if (!fs.existsSync(file)) return;
  const state = { ...JSON.parse(fs.readFileSync(file, "utf8")), status: "offline", updatedAt: new Date().toISOString() };
  fs.writeFileSync(file, `${JSON.stringify(state, null, 2)}\n`);
  git(["add", "--", "config.json"], dir);
  git([...BOT, "commit", "-q", "-m", "runner stopped: mark config offline"], dir);
  git(["push", "--quiet", "origin", `HEAD:refs/heads/${BRANCH}`], dir);
  log(`marked origin/${BRANCH} offline`);
}

// ------------------------------------------------------------------ children

const children = [];

function start(name, command, args, { env = {}, onOutput, fatalOnExit = true } = {}) {
  const shouldShutdownOnExit = () => typeof fatalOnExit === "function" ? Boolean(fatalOnExit()) : Boolean(fatalOnExit);
  const child = spawn(command, args, { cwd: ROOT, env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
  const handle = streamName => chunk => {
    const text = chunk.toString();
    try {
      fs.appendFileSync(path.join(RUNTIME, `${name}.log`), text);
    } catch (error) {
      log(`${name} could not write its log: ${error.message}`);
    }
    // Mirror both streams into Actions. Prefixing the stream makes the real
    // cloudflared failure distinguishable from the runner's own messages.
    for (const line of text.split(/\r?\n/).filter(Boolean)) {
      log(`[${name}:${streamName}] ${line}`);
    }
    onOutput?.(text);
  };
  child.stdout.on("data", handle("stdout"));
  child.stderr.on("data", handle("stderr"));
  child.on("error", error => {
    log(`${name} spawn error: ${error.stack || error.message}`);
    if (!shuttingDown && shouldShutdownOnExit()) void shutdown(`${name} could not start`, 1);
  });
  // `close` fires after stdout/stderr have closed. Using `exit` here can start
  // shutdown while cloudflared's final diagnostic is still buffered.
  child.on("close", (code, signal) => {
    if (shuttingDown) return;
    log(`${name} closed (code=${code} signal=${signal})`);
    if (shouldShutdownOnExit()) void shutdown(`${name} exited`, 1);
  });
  children.push(child);
  return child;
}
function waitForPort(port, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    const attempt = () => {
      const socket = net.connect(port, "127.0.0.1");
      socket.once("connect", () => { socket.destroy(); resolve(); });
      socket.once("error", () => {
        socket.destroy();
        if (Date.now() > deadline) reject(new Error(`port ${port} did not open within ${timeoutMs}ms`));
        else setTimeout(attempt, 500);
      });
    };
    attempt();
  });
}

async function waitForHealth(timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${RELAY_PORT}/healthz`);
      if (response.ok) return;
    } catch { /* relay not up yet */ }
    await sleep(500);
  }
  throw new Error("relay health check timed out");
}

function readTunnelUrl() {
  try {
    const logText = fs.readFileSync(path.join(RUNTIME, "cloudflared.log"), "utf8");
    return logText.match(/https:\/\/[-a-z0-9]+\.trycloudflare\.com/i)?.[0] ?? null;
  } catch {
    return null;
  }
}

async function waitForTunnelUrl(timeoutMs = 120000, child = null) {
  const deadline = Date.now() + timeoutMs;
  let closed = null;
  const onClose = (code, signal) => { closed = { code, signal }; };
  if (child) {
    if (child.exitCode !== null || child.signalCode !== null) {
      closed = { code: child.exitCode, signal: child.signalCode };
    } else {
      child.once("close", onClose);
    }
  }
  try {
    while (Date.now() < deadline) {
      const url = readTunnelUrl();
      if (url) return url;
      if (closed) {
        let output = "";
        try { output = fs.readFileSync(path.join(RUNTIME, "cloudflared.log"), "utf8"); } catch {}
        throw new Error(
          `cloudflared closed before publishing a Quick Tunnel URL (code=${closed.code} signal=${closed.signal}).\n` +
          output.slice(-6000)
        );
      }
      await sleep(500);
    }
    throw new Error(`cloudflared did not print a Quick Tunnel URL within ${timeoutMs}ms`);
  } finally {
    if (child) child.off("close", onClose);
  }
}

async function stopTunnelAttempt(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const closed = new Promise(resolve => child.once("close", resolve));
  child.kill("SIGTERM");
  const timedOut = await Promise.race([closed.then(() => false), sleep(5000).then(() => true)]);
  if (timedOut && child.exitCode === null && child.signalCode === null) {
    child.kill("SIGKILL");
    await Promise.race([closed, sleep(2000)]);
  }
}

async function startQuickTunnelWithRetry(extraArgs) {
  const maxAttempts = 4;
  const backoffMs = [60000, 120000, 240000];
  const logFile = path.join(RUNTIME, "cloudflared.log");
  const commandArgs = [
    "tunnel", "--no-autoupdate", "--url",
    `http://127.0.0.1:${RELAY_PORT}`,
    ...extraArgs
  ];

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    // Never let a stale URL from a previous failed attempt be accepted.
    fs.writeFileSync(logFile, "");
    log(`starting Cloudflare Quick Tunnel (attempt ${attempt}/${maxAttempts})`);
    let tunnelReady = false;
    const child = start("cloudflared", CLOUDFLARED_BIN, commandArgs, { fatalOnExit: () => tunnelReady });

    try {
      const publicUrl = await waitForTunnelUrl(120000, child);
      if (child.exitCode !== null || child.signalCode !== null) {
        throw new Error(`cloudflared exited immediately after announcing ${publicUrl} (code=${child.exitCode} signal=${child.signalCode})`);
      }
      tunnelReady = true;
      log(`Quick Tunnel URL obtained on attempt ${attempt}/${maxAttempts}`);
      return publicUrl;
    } catch (error) {
      let output = "";
      try { output = fs.readFileSync(logFile, "utf8"); } catch {}
      await stopTunnelAttempt(child);
      const diagnostic = `${error.message}\n${output}`;
      const isRateLimited = /\b429\b|Tunnelstore request failed|rate.?limit/i.test(diagnostic);

      if (!isRateLimited || attempt === maxAttempts) {
        throw new Error(
          `Cloudflare Quick Tunnel provisioning failed${isRateLimited ? ` after ${attempt} rate-limited attempts` : ""}.\n` +
          diagnostic.slice(-8000)
        );
      }

      const delay = backoffMs[attempt - 1];
      log(`Cloudflare rejected Quick Tunnel provisioning with HTTP 429; retrying in ${Math.round(delay / 1000)}s (${attempt + 1}/${maxAttempts})`);
      await sleep(delay);
    }
  }

  throw new Error("Cloudflare Quick Tunnel could not be provisioned after retries");
}


async function diagnoseTunnelDNS(host) {
  log(`DNS diagnostics for ${host}`);
  log(`System DNS: ${dns.getServers().join(", ")}`);

  const tests = [
    [
      "OS lookup",
      () => dns.promises.lookup(host, { all: true })
    ]
  ];

  for (const server of ["1.1.1.1", "8.8.8.8"]) {
    const resolver = new Resolver();
    resolver.setServers([server]);

    tests.push([
      `${server} A record`,
      () => resolver.resolve4(host)
    ]);
  }

  for (const [name, test] of tests) {
    try {
      const result = await test();
      log(`DNS ${name}: ${JSON.stringify(result)}`);
    } catch (error) {
      log(`DNS ${name} FAILED: ${error.code || error.message}`);
    }
  }
}

// A Quick Tunnel is announced before the edge route is live, so the link is
// only published once the public URL actually answers.
async function waitForPublicHealth(publicUrl, timeoutMs = 180000) {
  const deadline = Date.now() + timeoutMs;
  let attempt = 0;
  let lastError = "No response";

  while (Date.now() < deadline) {
    attempt++;

    try {
      const response = await fetch(`${publicUrl}/healthz`, {
        signal: AbortSignal.timeout(8000)
      });

      if (response.ok) {
        log(`Public health check passed (HTTP ${response.status})`);
        return;
      }

      const body = (await response.text()).slice(0, 300);

      lastError = `HTTP ${response.status}: ${body}`;

    } catch (error) {
      lastError = `${error.name}: ${error.message}`;

      if (error.cause?.code) {
        lastError += ` (${error.cause.code})`;
      }
    }

    log(`Health check ${attempt} failed: ${lastError}`);

    await sleep(3000);
  }

  throw new Error(
    `${publicUrl} did not become reachable. Last error: ${lastError}`
  );
}
// ---------------------------------------------------------------------- main

let shuttingDown = false;
let state = null;

async function shutdown(reason, code = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  log(`shutting down: ${reason}`);
  try {
    if (state) publish({ ...state, status: "offline", updatedAt: new Date().toISOString() }, "runner stopped: mark config offline");
  } catch (error) {
    log(`could not publish offline state: ${error.message}`);
  }
  for (const child of children) child.kill("SIGTERM");
  await sleep(300);
  process.exit(code);
}

async function run() {
  // A fresh runtime dir guarantees no stale tunnel URL or log is reused.
  fs.rmSync(RUNTIME, { recursive: true, force: true });
  fs.mkdirSync(RUNTIME, { recursive: true });

  const uuid = process.env.CONFIG_UUID || crypto.randomUUID();
  const template = fs.readFileSync(path.join(ROOT, "runner", "xray.template.json"), "utf8");
  const config = template
    .replaceAll("{{UUID}}", uuid)
    .replaceAll("{{VLESS_PATH}}", VLESS.path)
    .replaceAll("{{VMESS_PATH}}", VMESS.path);
  const xrayConfig = path.join(RUNTIME, "xray.json");
  fs.writeFileSync(xrayConfig, config);

  log("starting xray");
  start("xray", XRAY_BIN, ["run", "-c", xrayConfig]);
  await waitForPort(VLESS.port);
  await waitForPort(VMESS.port);

  log("starting relay");
  start("relay", process.execPath, [path.join(ROOT, "runner", "relay.mjs")], {
    env: { RELAY_PORT: String(RELAY_PORT), LINKS_FILE }
  });
  await waitForHealth();

  log("starting cloudflared quick tunnel with bounded 429 retries");
  const extraArgs = (process.env.CLOUDFLARED_EXTRA_ARGS || "").split(" ").filter(Boolean);
  const publicUrl = await startQuickTunnelWithRetry(extraArgs);
  const host = new URL(publicUrl).hostname;
  log(`tunnel announced: ${publicUrl}`);
  await diagnoseTunnelDNS(host);
  await waitForPublicHealth(publicUrl);
  log("tunnel is reachable");

  const { links, subscription } = buildLinks({ uuid, host, vlessPath: VLESS.path, vmessPath: VMESS.path, tag: TAG });
  const startedAt = new Date();
  state = {
    status: "online",
    tag: TAG,
    publicUrl,
    startedAt: startedAt.toISOString(),
    expiresAt: new Date(startedAt.getTime() + DURATION_MINUTES * 60_000).toISOString(),
    heartbeatSeconds: HEARTBEAT_SECONDS,
    updatedAt: startedAt.toISOString(),
    run: {
      repository: process.env.GITHUB_REPOSITORY ?? null,
      runId: process.env.GITHUB_RUN_ID ?? null,
      sha: process.env.GITHUB_SHA ?? null
    },
    subscriptionUrl: `${publicUrl}/sub`,
    subscription,
    links
  };

  fs.writeFileSync(LINKS_FILE, JSON.stringify(state, null, 2));
  publish(state, `config online: ${host}`);

  for (const link of links) console.log(`[runner] ${link.name}: ${link.uri}`);
  console.log(`[runner] subscription: ${state.subscriptionUrl}`);
  if (process.env.GITHUB_STEP_SUMMARY) {
    const rows = links.map(link => `| ${link.name} | \`${link.uri}\` |`).join("\n");
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, [
      "## Config runner is live",
      "",
      `- Tunnel: ${publicUrl}`,
      `- Subscription: ${state.subscriptionUrl}`,
      `- Expires: ${state.expiresAt}`,
      "",
      "| Config | Link |",
      "| --- | --- |",
      rows,
      ""
    ].join("\n"));
  }

  const heartbeat = setInterval(() => {
    state = { ...state, updatedAt: new Date().toISOString() };
    fs.writeFileSync(LINKS_FILE, JSON.stringify(state, null, 2));
    try {
      publish(state, `heartbeat ${state.updatedAt}`);
    } catch (error) {
      log(`heartbeat publish failed: ${error.message}`);
    }
  }, HEARTBEAT_SECONDS * 1000);

  // The workflow keeps this process alive until the job timeout or a cancel.
  await new Promise(resolve => setTimeout(resolve, DURATION_MINUTES * 60_000));
  clearInterval(heartbeat);
  await shutdown("duration elapsed");
}

process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));

const offlineMode = process.argv.includes("--offline");
try {
  if (offlineMode) {
    fs.mkdirSync(RUNTIME, { recursive: true });
    publishOffline();
  } else {
    await run();
  }
} catch (error) {
  log(`fatal: ${error.message}`);
  if (state) await shutdown("fatal error", 1);
  process.exit(1);
}
