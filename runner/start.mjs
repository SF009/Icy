// Runner orchestrator: starts Xray + the relay + a Cloudflare Quick Tunnel,
// verifies the public endpoint, then publishes subscription data to `config`.
//
//   node runner/start.mjs            start everything and heartbeat until stopped
//   node runner/start.mjs --offline  mark this run's published config offline
//
// Node.js built-ins only; `ws` is used by runner/relay.mjs.

import { spawn, execFileSync } from "node:child_process";
import crypto from "node:crypto";
import dns from "node:dns";
import { Resolver } from "node:dns/promises";
import fs from "node:fs";
import https from "node:https";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildLinks } from "./links.mjs";
import { VLESS, VMESS } from "./routes.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const RUNTIME = path.join(process.env.RUNNER_TEMP || os.tmpdir(), "config-runner");
const LINKS_FILE = path.join(RUNTIME, "links.json");
const LOG_FILE = path.join(RUNTIME, "cloudflared.log");

const XRAY_BIN = process.env.XRAY_BIN || "xray";
const CLOUDFLARED_BIN = process.env.CLOUDFLARED_BIN || "cloudflared";

function integerEnv(name, fallback, min, max) {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`${name} must be an integer between ${min} and ${max}; received ${raw}`);
  }
  return value;
}

const RELAY_PORT = integerEnv("RELAY_PORT", 8080, 1, 65535);
const HEARTBEAT_SECONDS = integerEnv("HEARTBEAT_SECONDS", 120, 30, 3600);
const DURATION_MINUTES = integerEnv("DURATION_MINUTES", 330, 1, 350);
// Cloudflare's own Quick Tunnel component tests allow up to four minutes
// for a newly allocated trycloudflare.com hostname to become reachable.
const PUBLIC_HEALTH_TIMEOUT_MS = integerEnv("PUBLIC_HEALTH_TIMEOUT_MS", 240000, 15000, 600000);
const MAX_TUNNEL_ATTEMPTS = integerEnv("MAX_TUNNEL_ATTEMPTS", 5, 1, 8);
// Prefer a remotely-managed Named Tunnel when both values are configured.
// The token is passed to cloudflared through its environment, never logged.
const CLOUDFLARE_TUNNEL_TOKEN = String(process.env.CLOUDFLARE_TUNNEL_TOKEN || "").trim();
const CLOUDFLARE_TUNNEL_URL = String(process.env.CLOUDFLARE_TUNNEL_URL || "").trim();
const TAG = process.env.CONFIG_TAG || "GH-Runner";
const PUBLISH = !["false", "0", "no"].includes(String(process.env.PUBLISH || "true").toLowerCase());
const BRANCH = process.env.CONFIG_BRANCH || "config";
const RUN_ID = process.env.GITHUB_RUN_ID || null;
const BOT = [
  "-c", "user.name=github-actions[bot]",
  "-c", "user.email=41898282+github-actions[bot]@users.noreply.github.com"
];

const log = message => console.log(`[runner] ${message}`);
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const children = [];

let shuttingDown = false;
let shutdownPromise = null;
let state = null;
let heartbeatTimer = null;

function git(args, cwd = ROOT) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"]
  }).trim();
}

function tryGit(args, cwd = ROOT) {
  try {
    return git(args, cwd);
  } catch {
    return null;
  }
}

const GIT_OBJECT_FORMAT = git(["rev-parse", "--show-object-format"]);
if (!["sha1", "sha256"].includes(GIT_OBJECT_FORMAT)) {
  throw new Error(`unsupported Git object format: ${GIT_OBJECT_FORMAT}`);
}

class SupersededRunError extends Error {
  constructor(message) {
    super(message);
    this.name = "SupersededRunError";
  }
}

function compareRunIds(a, b) {
  const left = String(a ?? "");
  const right = String(b ?? "");
  if (!/^\d+$/.test(left) || !/^\d+$/.test(right)) return 0;
  const x = BigInt(left);
  const y = BigInt(right);
  return x < y ? -1 : x > y ? 1 : 0;
}

function makePublisherRepo(name) {
  const dir = path.join(RUNTIME, name);
  const remote = tryGit(["config", "--get", "remote.origin.url"]);
  if (!remote) throw new Error("no origin remote: run this inside a Git checkout");

  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  git(["init", `--object-format=${GIT_OBJECT_FORMAT}`, "-q", "-b", "publish", dir]);
  git(["remote", "add", "origin", remote], dir);

  const extraHeaders = tryGit(["config", "--get-all", "http.https://github.com/.extraheader"]);
  for (const header of (extraHeaders || "").split("\n").filter(Boolean)) {
    git(["config", "--add", "http.https://github.com/.extraheader", header], dir);
  }

  return dir;
}

function fetchPublishedState(dir) {
  const listing = git(["ls-remote", "--heads", "origin", `refs/heads/${BRANCH}`], dir);
  if (!listing) return { expectedSha: null, remoteState: null };

  git(["fetch", "--depth=1", "origin", `refs/heads/${BRANCH}`], dir);
  const expectedSha = git(["rev-parse", "FETCH_HEAD"], dir);
  const raw = tryGit(["show", "FETCH_HEAD:config.json"], dir);
  let remoteState = null;
  if (raw) {
    try {
      remoteState = JSON.parse(raw);
    } catch (error) {
      throw new Error(`published config.json is invalid JSON: ${error.message}`);
    }
  }
  return { expectedSha, remoteState };
}

function assertNotSuperseded(incomingState, remoteState) {
  const incomingRunId = incomingState?.run?.runId ?? RUN_ID;
  const remoteRunId = remoteState?.run?.runId;
  if (!incomingRunId || !remoteRunId || String(incomingRunId) === String(remoteRunId)) return;

  if (incomingState.status === "offline") {
    throw new SupersededRunError(
      `not marking config offline: branch belongs to run ${remoteRunId}, current run is ${incomingRunId}`
    );
  }

  if (compareRunIds(incomingRunId, remoteRunId) < 0) {
    throw new SupersededRunError(
      `run ${incomingRunId} is older than published run ${remoteRunId}; refusing stale publish`
    );
  }
}

function pushWithLease(dir, expectedSha) {
  // Refuse to overwrite a branch that changed after our fetch. This prevents
  // a cancelled/older runner from replacing a newer run's publication.
  const lease = expectedSha
    ? `--force-with-lease=refs/heads/${BRANCH}:${expectedSha}`
    : `--force-with-lease=refs/heads/${BRANCH}:`;
  git(["push", lease, "--quiet", "origin", `HEAD:refs/heads/${BRANCH}`], dir);
}

function commitPublishedFiles(dir, publishedState, message) {
  fs.writeFileSync(path.join(dir, "config.json"), `${JSON.stringify(publishedState, null, 2)}\n`);
  if (typeof publishedState.subscription === "string") {
    fs.writeFileSync(path.join(dir, "sub.txt"), `${publishedState.subscription}\n`);
  }
  git(["add", "--", "config.json", "sub.txt"], dir);
  git([...BOT, "commit", "-q", "-m", message], dir);
}

function publish(publishedState, message) {
  if (!PUBLISH) {
    log("PUBLISH=false, skipping Git publish");
    return false;
  }

  const dir = makePublisherRepo("publish");
  const { expectedSha, remoteState } = fetchPublishedState(dir);
  assertNotSuperseded(publishedState, remoteState);
  commitPublishedFiles(dir, publishedState, message);
  pushWithLease(dir, expectedSha);
  log(`published ${publishedState.status} state to origin/${BRANCH}`);
  return true;
}

/**
 * The workflow's always() cleanup runs even for cancelled jobs. Only the run
 * that currently owns config.json may mark it offline; this prevents an older
 * cancelled job from taking a newer job's live config offline.
 */
function publishOffline() {
  if (!PUBLISH) {
    log("PUBLISH=false, skipping offline publish");
    return;
  }

  const dir = makePublisherRepo("offline");
  const { expectedSha, remoteState } = fetchPublishedState(dir);
  if (!remoteState) {
    log(`origin/${BRANCH} has no published config; nothing to mark offline`);
    return;
  }

  if (RUN_ID && String(remoteState?.run?.runId ?? "") !== String(RUN_ID)) {
    log(
      `skipping offline publish: config belongs to run ${remoteState?.run?.runId ?? "unknown"}, ` +
      `not current run ${RUN_ID}`
    );
    return;
  }

  const offlineState = {
    ...remoteState,
    status: "offline",
    updatedAt: new Date().toISOString()
  };
  commitPublishedFiles(dir, offlineState, "runner stopped: mark config offline");
  pushWithLease(dir, expectedSha);
  log(`marked origin/${BRANCH} offline`);
}

// ------------------------------------------------------------------ children

function start(name, command, args, { env = {}, onOutput, fatalOnExit = true } = {}) {
  const shouldShutdownOnExit = () =>
    typeof fatalOnExit === "function" ? Boolean(fatalOnExit()) : Boolean(fatalOnExit);

  const child = spawn(command, args, {
    cwd: ROOT,
    env: { ...process.env, ...env },
    stdio: ["ignore", "pipe", "pipe"]
  });

  const handle = streamName => chunk => {
    const output = chunk.toString();
    try {
      fs.appendFileSync(path.join(RUNTIME, `${name}.log`), output);
    } catch (error) {
      log(`${name} could not write its log: ${error.message}`);
    }

    for (const line of output.split(/\r?\n/).filter(Boolean)) {
      log(`[${name}:${streamName}] ${line}`);
    }
    onOutput?.(output);
  };

  child.stdout.on("data", handle("stdout"));
  child.stderr.on("data", handle("stderr"));
  child.on("error", error => {
    log(`${name} spawn error: ${error.stack || error.message}`);
    if (!shuttingDown && shouldShutdownOnExit()) {
      void shutdown(`${name} could not start`, 1);
    }
  });
  child.on("close", (code, signal) => {
    if (shuttingDown) return;
    log(`${name} closed (code=${code} signal=${signal})`);
    if (shouldShutdownOnExit()) void shutdown(`${name} exited`, 1);
  });

  children.push(child);
  return child;
}

function isRunning(child) {
  return Boolean(child) && child.exitCode === null && child.signalCode === null;
}

async function stopChild(child) {
  if (!isRunning(child)) return;

  const closed = new Promise(resolve => child.once("close", resolve));
  child.kill("SIGTERM");
  const timedOut = await Promise.race([
    closed.then(() => false),
    sleep(5000).then(() => true)
  ]);

  if (timedOut && isRunning(child)) {
    child.kill("SIGKILL");
    await Promise.race([closed, sleep(2000)]);
  }
}

function waitForPort(port, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    const attempt = () => {
      const socket = net.connect(port, "127.0.0.1");
      socket.setTimeout(1500);
      socket.once("connect", () => {
        socket.destroy();
        resolve();
      });
      socket.once("timeout", () => {
        socket.destroy();
        if (Date.now() >= deadline) reject(new Error(`port ${port} did not open within ${timeoutMs}ms`));
        else setTimeout(attempt, 500);
      });
      socket.once("error", () => {
        socket.destroy();
        if (Date.now() >= deadline) reject(new Error(`port ${port} did not open within ${timeoutMs}ms`));
        else setTimeout(attempt, 500);
      });
    };
    attempt();
  });
}

async function waitForHealth(timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  let lastError = "no response";

  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${RELAY_PORT}/healthz`, {
        signal: AbortSignal.timeout(5000)
      });
      if (response.ok) return;
      lastError = `HTTP ${response.status}: ${(await response.text()).slice(0, 300)}`;
    } catch (error) {
      lastError = formatError(error);
    }
    await sleep(500);
  }

  throw new Error(`relay health check timed out: ${lastError}`);
}

function readTunnelUrl() {
  try {
    const logText = fs.readFileSync(LOG_FILE, "utf8");
    return logText.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/i)?.[0] ?? null;
  } catch {
    return null;
  }
}

async function waitForTunnelUrl(timeoutMs = 120000, child = null) {
  const deadline = Date.now() + timeoutMs;
  let closed = null;
  const onClose = (code, signal) => { closed = { code, signal }; };

  if (child) {
    if (!isRunning(child)) {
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
        try { output = fs.readFileSync(LOG_FILE, "utf8"); } catch {}
        throw new Error(
          `cloudflared closed before publishing a Quick Tunnel URL ` +
          `(code=${closed.code} signal=${closed.signal}).\n${output.slice(-6000)}`
        );
      }
      await sleep(500);
    }
    throw new Error(`cloudflared did not print a Quick Tunnel URL within ${timeoutMs}ms`);
  } finally {
    if (child) child.off("close", onClose);
  }
}

async function waitForTunnelConnection(child, timeoutMs = 60000) {
  const deadline = Date.now() + timeoutMs;
  let closed = null;
  const onClose = (code, signal) => { closed = { code, signal }; };
  if (!isRunning(child)) {
    throw retryableTunnelError("cloudflared exited before registering its tunnel connection", "connect");
  }
  child.once("close", onClose);

  try {
    while (Date.now() < deadline) {
      if (closed || !isRunning(child)) {
        throw retryableTunnelError(
          `cloudflared exited before registering its tunnel connection (code=${closed?.code ?? child.exitCode} signal=${closed?.signal ?? child.signalCode})`,
          "connect"
        );
      }

      let output = "";
      try { output = fs.readFileSync(LOG_FILE, "utf8"); } catch {}
      if (/Registered tunnel connection/i.test(output)) {
        log("Cloudflare tunnel connection registered");
        return;
      }

      // A printed trycloudflare URL does not, by itself, prove that the
      // connector has registered its edge connection.
      await sleep(500);
    }

    throw retryableTunnelError(
      `cloudflared did not register a tunnel connection within ${timeoutMs}ms`,
      "connect"
    );
  } finally {
    child.off("close", onClose);
  }
}

function errorCode(error) {
  let current = error;
  for (let depth = 0; current && depth < 5; depth++, current = current.cause) {
    if (typeof current.code === "string") return current.code;
    if (typeof current.errno === "string") return current.errno;
  }
  return null;
}

function formatError(error) {
  const code = errorCode(error);
  const message = error?.message || String(error);
  return code && !message.includes(code) ? `${message} (${code})` : message;
}

const DNS_ERROR_CODES = new Set(["ENOTFOUND", "EAI_AGAIN", "ENODATA", "ENONAME"]);
const TRANSIENT_NETWORK_CODES = new Set([
  ...DNS_ERROR_CODES,
  "ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "EHOSTUNREACH", "ENETUNREACH",
  "EPIPE", "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_SOCKET", "ERR_SOCKET_CONNECTION_TIMEOUT"
]);

function isRetryableFetchError(error) {
  const code = errorCode(error);
  return TRANSIENT_NETWORK_CODES.has(code) ||
    error?.name === "TimeoutError" || error?.name === "AbortError";
}

async function dohLookup(label, endpoint) {
  try {
    const response = await fetch(endpoint, {
      headers: { accept: "application/dns-json" },
      signal: AbortSignal.timeout(5000)
    });
    if (!response.ok) {
      log(`DNS ${label}: DoH returned HTTP ${response.status}`);
      return;
    }

    const data = await response.json();
    const statusNames = { 0: "NOERROR", 1: "FORMERR", 2: "SERVFAIL", 3: "NXDOMAIN", 4: "NOTIMP", 5: "REFUSED" };
    const answers = (data.Answer || []).map(record => `${record.type}:${record.data}`);
    log(`DNS ${label}: ${statusNames[data.Status] || `status=${data.Status}`} answers=${answers.join(",") || "none"}`);
  } catch (error) {
    log(`DNS ${label} DoH failed: ${formatError(error)}`);
  }
}

async function resolveWithTimeout(resolver, operation, timeoutMs, label) {
  let timer = null;
  try {
    return await Promise.race([
      operation(),
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          resolver.cancel();
          const error = new Error(`${label} timed out after ${timeoutMs}ms`);
          error.code = "ETIMEDOUT";
          reject(error);
        }, timeoutMs);
      })
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function httpsGetWithPinnedAddress(hostname, address, requestPath, accept = "*/*", timeoutMs = 8000) {
  const family = net.isIP(address);
  if (!family) {
    return Promise.reject(new Error(`invalid IP address for pinned HTTPS request: ${address}`));
  }

  return new Promise((resolve, reject) => {
    const request = https.request({
      protocol: "https:",
      hostname,
      port: 443,
      path: requestPath,
      method: "GET",
      headers: { accept },
      lookup: (_hostname, options, callback) => {
        if (options?.all) {
          callback(null, [{ address, family }]);
        } else {
          callback(null, address, family);
        }
      }
    }, response => {
      const chunks = [];
      let size = 0;
      response.on("data", chunk => {
        if (size >= 16384) return;
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        const remaining = 16384 - size;
        chunks.push(buffer.subarray(0, remaining));
        size += Math.min(buffer.length, remaining);
      });
      response.on("error", reject);
      response.on("end", () => {
        resolve({
          statusCode: response.statusCode || 0,
          body: Buffer.concat(chunks).toString("utf8")
        });
      });
    });

    const timer = setTimeout(() => {
      const error = new Error(`HTTPS request to ${hostname} timed out after ${timeoutMs}ms`);
      error.code = "ETIMEDOUT";
      request.destroy(error);
    }, timeoutMs);
    request.on("close", () => clearTimeout(timer));
    request.on("error", reject);
    request.end();
  });
}

const DOH_RESOLVERS = [
  { label: "Cloudflare DoH", hostname: "cloudflare-dns.com", address: "1.1.1.1", path: "/dns-query" },
  { label: "Google DoH", hostname: "dns.google", address: "8.8.8.8", path: "/resolve" }
];

const DNS_STATUS_NAMES = {
  0: "NOERROR",
  1: "FORMERR",
  2: "SERVFAIL",
  3: "NXDOMAIN",
  4: "NOTIMP",
  5: "REFUSED"
};

async function queryDohResolver(host, resolver, type) {
  const requestPath = `${resolver.path}?name=${encodeURIComponent(host)}&type=${type}`;
  try {
    // Pin the DoH request to the resolver IP. This avoids depending on the
    // runner's potentially stale DNS cache even to reach the DNS service.
    const response = await httpsGetWithPinnedAddress(
      resolver.hostname,
      resolver.address,
      requestPath,
      "application/dns-json",
      7000
    );
    if (response.statusCode !== 200) {
      return { type, status: null, statusName: `HTTP ${response.statusCode}`, addresses: [], error: response.body.slice(0, 200) };
    }

    const data = JSON.parse(response.body);
    const recordType = type === "A" ? 1 : 28;
    const addresses = (data.Answer || [])
      .filter(record => record.type === recordType && net.isIP(String(record.data)) !== 0)
      .map(record => String(record.data));
    return {
      type,
      status: data.Status,
      statusName: DNS_STATUS_NAMES[data.Status] || `status=${data.Status}`,
      addresses
    };
  } catch (error) {
    return { type, status: null, statusName: "ERROR", addresses: [], error: formatError(error) };
  }
}

async function resolveTunnelHostViaDoh(host) {
  const resolvers = await Promise.all(DOH_RESOLVERS.map(async resolver => {
    const queries = await Promise.all(["A", "AAAA"].map(type => queryDohResolver(host, resolver, type)));
    return {
      label: resolver.label,
      queries,
      addresses: [...new Set(queries.flatMap(query => query.addresses))]
    };
  }));

  const addresses = [...new Set(resolvers.flatMap(resolver => resolver.addresses))];
  const summary = resolvers.map(resolver =>
    `${resolver.label}[${resolver.queries.map(query =>
      `${query.type}=${query.statusName}${query.addresses.length ? `(${query.addresses.join(",")})` : ""}`
    ).join("/")}]`
  ).join("; ");
  const confirmedNxDomain = resolvers.length === DOH_RESOLVERS.length &&
    resolvers.every(resolver => resolver.queries.length === 2 &&
      resolver.queries.every(query => query.status === 3));

  return { addresses, summary, confirmedNxDomain, resolvers };
}

async function diagnoseTunnelDNS(host) {
  // Run diagnostics only after the public health endpoint has worked. This
  // keeps startup DNS propagation separate from the local Xray/relay checks.
  log(`DNS diagnostics after successful public health check: ${host}`);
  log(`System DNS servers: ${dns.getServers().join(", ") || "OS default"}`);

  let lookupTimer = null;
  try {
    const addresses = await Promise.race([
      dns.promises.lookup(host, { all: true, verbatim: true }),
      new Promise((_, reject) => {
        lookupTimer = setTimeout(() => {
          const timeout = new Error("system DNS lookup timed out");
          timeout.code = "ETIMEDOUT";
          reject(timeout);
        }, 5000);
      })
    ]);
    log(`DNS OS lookup: ${JSON.stringify(addresses)}`);
  } catch (error) {
    log(`DNS OS lookup failed: ${formatError(error)}`);
  } finally {
    if (lookupTimer) clearTimeout(lookupTimer);
  }

  for (const server of ["1.1.1.1", "8.8.8.8"]) {
    const resolver = new Resolver();
    resolver.setServers([server]);
    try {
      const records = await resolveWithTimeout(
        resolver,
        () => resolver.resolve4(host),
        5000,
        `DNS query to ${server}`
      );
      log(`DNS ${server} A records: ${records.join(", ")}`);
    } catch (error) {
      log(`DNS ${server} A lookup failed: ${formatError(error)}`);
    }
  }

  const name = encodeURIComponent(host);
  await Promise.all([
    dohLookup("Cloudflare DoH", `https://cloudflare-dns.com/dns-query?name=${name}&type=A`),
    dohLookup("Google DoH", `https://dns.google/resolve?name=${name}&type=A`)
  ]);
}

function retryableTunnelError(message, stage, cause = null) {
  const error = new Error(message, cause ? { cause } : undefined);
  error.name = "RetryableTunnelError";
  error.retryable = true;
  error.stage = stage;
  return error;
}

async function createQuickTunnelAttempt(extraArgs, attemptNumber) {
  fs.writeFileSync(LOG_FILE, "");
  log(`starting Cloudflare Quick Tunnel (attempt ${attemptNumber}/${MAX_TUNNEL_ATTEMPTS})`);

  // While the tunnel is being validated, its exit is handled by this attempt's
  // retry loop. Only an already validated tunnel is fatal if it later exits.
  const lifecycle = { active: false };
  const commandArgs = [
    "tunnel", "--no-autoupdate", "--url",
    `http://127.0.0.1:${RELAY_PORT}`,
    ...extraArgs
  ];
  const child = start("cloudflared", CLOUDFLARED_BIN, commandArgs, {
    fatalOnExit: () => lifecycle.active
  });

  try {
    const publicUrl = await waitForTunnelUrl(120000, child);
    await waitForTunnelConnection(child, 60000);
    if (!isRunning(child)) {
      throw new Error(`cloudflared exited immediately after announcing ${publicUrl}`);
    }
    const parsed = new URL(publicUrl);
    if (parsed.protocol !== "https:" || !parsed.hostname.endsWith(".trycloudflare.com")) {
      throw new Error(`cloudflared returned an unexpected Quick Tunnel URL: ${publicUrl}`);
    }

    log(`Quick Tunnel URL obtained on attempt ${attemptNumber}/${MAX_TUNNEL_ATTEMPTS}`);
    return {
      kind: "quick",
      publicUrl,
      host: parsed.hostname,
      child,
      activate() { lifecycle.active = true; },
      deactivate() { lifecycle.active = false; }
    };
  } catch (error) {
    lifecycle.active = false;
    let output = "";
    try { output = fs.readFileSync(LOG_FILE, "utf8"); } catch {}
    await stopChild(child);

    const diagnostic = `${error.message}\n${output}`;
    const permanent = /unknown flag|flag provided but not defined|unknown command|permission denied|executable file not found|no such file or directory/i.test(diagnostic);
    const retryable = !permanent;
    const wrapped = new Error(
      `Cloudflare Quick Tunnel creation failed${/\b429\b|Tunnelstore request failed|rate.?limit/i.test(diagnostic) ? " (HTTP 429 rate limited)" : ""}.\n` +
      diagnostic.slice(-8000),
      { cause: error }
    );
    wrapped.retryable = retryable;
    wrapped.stage = "provision";
    throw wrapped;
  }
}

function getNamedTunnelConfig() {
  const hasToken = Boolean(CLOUDFLARE_TUNNEL_TOKEN);
  const hasUrl = Boolean(CLOUDFLARE_TUNNEL_URL);
  if (!hasToken && !hasUrl) return null;
  if (!hasToken || !hasUrl) {
    throw new Error(
      "Named Tunnel configuration is incomplete: set both CLOUDFLARE_TUNNEL_TOKEN " +
      "(GitHub Actions secret) and CLOUDFLARE_TUNNEL_URL (GitHub Actions variable)."
    );
  }

  let parsed;
  try {
    parsed = new URL(CLOUDFLARE_TUNNEL_URL);
  } catch {
    throw new Error("CLOUDFLARE_TUNNEL_URL must be a valid HTTPS URL, for example https://vpn.example.com");
  }
  if (
    parsed.protocol !== "https:" ||
    !parsed.hostname ||
    parsed.username ||
    parsed.password ||
    parsed.port ||
    (parsed.pathname && parsed.pathname !== "/") ||
    parsed.search ||
    parsed.hash
  ) {
    throw new Error(
      "CLOUDFLARE_TUNNEL_URL must be an HTTPS origin only (no port, path, query, or fragment)."
    );
  }

  return {
    token: CLOUDFLARE_TUNNEL_TOKEN,
    publicUrl: parsed.origin,
    host: parsed.hostname
  };
}

async function createNamedTunnelAttempt(attemptNumber, config) {
  fs.writeFileSync(LOG_FILE, "");
  log("starting Cloudflare Named Tunnel (attempt " + attemptNumber + "/" + MAX_TUNNEL_ATTEMPTS + ")");

  const lifecycle = { active: false };
  const child = start("cloudflared", CLOUDFLARED_BIN, [
    "tunnel", "--no-autoupdate", "run"
  ], {
    env: { TUNNEL_TOKEN: config.token },
    fatalOnExit: () => lifecycle.active
  });

  try {
    await waitForTunnelConnection(child, 60000);
    if (!isRunning(child)) {
      throw retryableTunnelError("cloudflared exited immediately after connecting the Named Tunnel", "connect");
    }

    log("Cloudflare Named Tunnel connection registered");
    return {
      kind: "named",
      publicUrl: config.publicUrl,
      host: config.host,
      child,
      activate() { lifecycle.active = true; },
      deactivate() { lifecycle.active = false; }
    };
  } catch (error) {
    lifecycle.active = false;
    let output = "";
    try { output = fs.readFileSync(LOG_FILE, "utf8"); } catch {}
    await stopChild(child);

    const wrapped = new Error(
      "Cloudflare Named Tunnel connection failed.\n" + error.message + "\n" + output.slice(-8000),
      { cause: error }
    );
    wrapped.retryable = true;
    wrapped.stage = "connect";
    throw wrapped;
  }
}

async function waitForPublicHealth(session, timeoutMs = PUBLIC_HEALTH_TIMEOUT_MS) {
  // Probe the public hostname after a short edge/DNS warm-up. Quick Tunnel
  // hostnames are temporary; Named Tunnel hostnames should already have DNS.
  log("Waiting 15s before public health probes for tunnel hostname startup");
  await sleep(15000);
  if (!isRunning(session.child)) {
    throw retryableTunnelError("cloudflared exited during Quick Tunnel startup delay", "health");
  }

  const deadline = Date.now() + timeoutMs;
  let attempt = 0;
  let lastError = "no response";
  let lastLogAt = 0;
  let lastDohAt = 0;
  let lastDohResult = null;

  while (Date.now() < deadline) {
    if (!isRunning(session.child)) {
      throw retryableTunnelError("cloudflared exited while public health was being checked", "health");
    }

    attempt++;
    try {
      const response = await fetch(`${session.publicUrl}/healthz`, {
        signal: AbortSignal.timeout(8000),
        redirect: "manual"
      });

      if (response.ok) {
        log(`Public health check passed (HTTP ${response.status})`);
        return;
      }

      const body = (await response.text()).slice(0, 500).replace(/\s+/g, " ");
      lastError = `HTTP ${response.status}${body ? `: ${body}` : ""}`;

      // During Quick Tunnel startup, even an edge 4xx can be a transient
      // route/hostname state. Keep polling this hostname for a bounded window;
      // if it never returns 200, the outer loop retires it and provisions a new one.
    } catch (error) {
      if (error?.retryable === false) throw error;
      lastError = formatError(error);
      const code = errorCode(error);

      if (DNS_ERROR_CODES.has(code) && Date.now() - lastDohAt >= 15000) {
        lastDohAt = Date.now();
        lastDohResult = await resolveTunnelHostViaDoh(session.host);

        if (lastDohResult.addresses.length > 0) {
          for (const address of lastDohResult.addresses) {
            try {
              const pinnedResponse = await httpsGetWithPinnedAddress(
                session.host,
                address,
                "/healthz",
                "*/*",
                8000
              );
              if (pinnedResponse.statusCode >= 200 && pinnedResponse.statusCode < 300) {
                log(`Public health check passed via DoH-resolved address ${address} (HTTP ${pinnedResponse.statusCode})`);
                return;
              }
              lastError = `system DNS ${code}; DoH resolved ${address}, but HTTPS returned HTTP ${pinnedResponse.statusCode}`;
            } catch (probeError) {
              lastError = `system DNS ${code}; DoH resolved ${address}, but pinned HTTPS failed: ${formatError(probeError)}`;
            }
          }
        } else {
          lastError = `${lastError}; DNS-over-HTTPS: ${lastDohResult.summary}`;
        }
      }

      if (!isRetryableFetchError(error) && !DNS_ERROR_CODES.has(code) && error?.retryable !== true) {
        const permanent = new Error(`public health check failed: ${lastError}`, { cause: error });
        permanent.retryable = false;
        permanent.stage = "health";
        throw permanent;
      }
    }

    const now = Date.now();
    if (now - lastLogAt >= 15000) {
      log(`Public health attempt ${attempt} not ready: ${lastError}`);
      if (lastDohResult) log(`DNS-over-HTTPS diagnostics: ${lastDohResult.summary}`);
      lastLogAt = now;
    }
    await sleep(3000);
  }

  const timeoutError = retryableTunnelError(
    `${session.publicUrl} did not become reachable within ${timeoutMs}ms; last error: ${lastError}`,
    "health"
  );

  if (lastDohResult && lastDohResult.addresses.length === 0) {
    const confirmedNxDomain = lastDohResult.confirmedNxDomain;
    timeoutError.stage = confirmedNxDomain ? "dns-publication" : "dns-diagnostics";

    // A Quick Tunnel can be announced before its temporary DNS name is visible.
    // Retire that hostname and provision a fresh one using the bounded outer
    // retry loop. For Named Tunnels, NXDOMAIN is a DNS/hostname configuration
    // error; repeatedly restarting a connected tunnel cannot repair its DNS.
    timeoutError.retryable = !confirmedNxDomain || session.kind === "quick";
    timeoutError.message += confirmedNxDomain
      ? (session.kind === "quick"
          ? "; Cloudflare and Google DoH both returned NXDOMAIN for A and AAAA; retiring this unpublished Quick Tunnel hostname and retrying with a fresh one"
          : "; Cloudflare and Google DoH both returned NXDOMAIN for the configured Named Tunnel hostname; verify its DNS CNAME and public-hostname configuration")
      : "; neither Cloudflare nor Google DoH returned a usable IP address (" + lastDohResult.summary + "); retrying within the configured attempt limit";
  }

  throw timeoutError;
}

async function establishTunnel(extraArgs) {
  const namedConfig = getNamedTunnelConfig();
  log(namedConfig ? "using configured Cloudflare Named Tunnel" : "using Cloudflare Quick Tunnel fallback");
  let lastError = null;

  for (let attempt = 1; attempt <= MAX_TUNNEL_ATTEMPTS; attempt++) {
    let session = null;
    try {
      session = namedConfig
        ? await createNamedTunnelAttempt(attempt, namedConfig)
        : await createQuickTunnelAttempt(extraArgs, attempt);
      log(`tunnel announced: ${session.publicUrl}`);
      await waitForPublicHealth(session);
      await diagnoseTunnelDNS(session.host);

      if (!isRunning(session.child)) {
        throw retryableTunnelError("cloudflared exited after the health check", "health");
      }

      session.activate();
      log("tunnel is reachable");
      return session;
    } catch (error) {
      lastError = error;
      if (session) {
        session.deactivate();
        await stopChild(session.child);
      }

      if (error.retryable === false || attempt === MAX_TUNNEL_ATTEMPTS) {
        throw new Error(
          `Cloudflare tunnel could not be made reachable after ${attempt} attempt(s). ` +
          `Last stage: ${error.stage || "unknown"}. ${error.message}`
        );
      }

      const rateLimited = /HTTP 429|rate.?limit/i.test(error.message);
      const baseDelay = rateLimited ? 10000 : 60000;
      const maxDelay = rateLimited ? 60000 : 240000;
      const backoffCeiling = Math.min(maxDelay, baseDelay * 2 ** (attempt - 1));
      // Match Cloudflare's own Quick Tunnel test strategy: exponential backoff
      // with jitter for provisioning rate limits, rather than rapid retries.
      const delay = Math.round(backoffCeiling * (0.5 + Math.random() * 0.5));
      log(
        `Tunnel attempt ${attempt}/${MAX_TUNNEL_ATTEMPTS} failed during ${error.stage || "startup"}: ` +
        `${error.message.slice(0, 700)}. Recreating tunnel in ${Math.round(delay / 1000)}s.`
      );
      await sleep(delay);
    }
  }

  throw new Error(`Cloudflare tunnel startup failed: ${lastError?.message || "unknown error"}`);
}

// ---------------------------------------------------------------------- main

async function shutdown(reason, code = 0) {
  if (shutdownPromise) return shutdownPromise;

  shutdownPromise = (async () => {
    shuttingDown = true;
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }

    log(`shutting down: ${reason}`);
    if (state) {
      try {
        publish(
          { ...state, status: "offline", updatedAt: new Date().toISOString() },
          "runner stopped: mark config offline"
        );
      } catch (error) {
        log(`could not publish offline state: ${error.message}`);
      }
    }

    await Promise.all(children.map(child => stopChild(child)));
    process.exit(code);
  })();

  return shutdownPromise;
}

async function run() {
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
  const xray = start("xray", XRAY_BIN, ["run", "-c", xrayConfig]);
  await waitForPort(VLESS.port);
  await waitForPort(VMESS.port);
  if (!isRunning(xray)) throw new Error("Xray exited before both inbound ports became ready");

  log("starting relay");
  const relay = start("relay", process.execPath, [path.join(ROOT, "runner", "relay.mjs")], {
    env: { RELAY_PORT: String(RELAY_PORT), LINKS_FILE }
  });
  await waitForHealth();
  if (!isRunning(relay)) throw new Error("relay exited before its health endpoint became ready");

  log("starting Cloudflare Quick Tunnel with provisioning and public-health retries");
  const extraArgs = (process.env.CLOUDFLARED_EXTRA_ARGS || "").split(/\s+/).filter(Boolean);
  const tunnel = await establishTunnel(extraArgs);
  const { host, publicUrl } = tunnel;

  const { links, subscription } = buildLinks({
    uuid,
    host,
    vlessPath: VLESS.path,
    vmessPath: VMESS.path,
    tag: TAG
  });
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
      runId: RUN_ID,
      sha: process.env.GITHUB_SHA ?? null
    },
    subscriptionUrl: `${publicUrl}/sub`,
    subscription,
    links
  };

  fs.writeFileSync(LINKS_FILE, JSON.stringify(state, null, 2));
  publish(state, `config online: ${host}`);

  for (const link of links) log(`${link.name}: ${link.uri}`);
  log(`subscription: ${state.subscriptionUrl}`);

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

  heartbeatTimer = setInterval(() => {
    state = { ...state, updatedAt: new Date().toISOString() };
    fs.writeFileSync(LINKS_FILE, JSON.stringify(state, null, 2));
    try {
      publish(state, `heartbeat ${state.updatedAt}`);
    } catch (error) {
      log(`heartbeat publish failed: ${error.message}`);
      if (error instanceof SupersededRunError) {
        void shutdown("a newer workflow run superseded this runner", 0);
      }
    }
  }, HEARTBEAT_SECONDS * 1000);

  await new Promise(resolve => setTimeout(resolve, DURATION_MINUTES * 60_000));
  await shutdown("duration elapsed", 0);
}

process.on("SIGINT", () => void shutdown("SIGINT", 0));
process.on("SIGTERM", () => void shutdown("SIGTERM", 0));

const offlineMode = process.argv.includes("--offline");
try {
  if (offlineMode) {
    fs.mkdirSync(RUNTIME, { recursive: true });
    publishOffline();
  } else {
    await run();
  }
} catch (error) {
  log(`fatal: ${error.stack || error.message}`);
  // Always stop child processes, even when startup fails before publishing an
  // online state. Previously, a pre-publication failure could leave orphans.
  await shutdown("fatal error", 1);
}
