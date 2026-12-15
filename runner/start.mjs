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
const PUBLIC_HEALTH_TIMEOUT_MS = integerEnv("PUBLIC_HEALTH_TIMEOUT_MS", 120000, 15000, 300000);
// Cloudflare's own Quick Tunnel component tests allow up to four minutes for
// a newly allocated trycloudflare.com hostname to become reachable.
const AUTHORITATIVE_DNS_TIMEOUT_MS = integerEnv("AUTHORITATIVE_DNS_TIMEOUT_MS", 240000, 15000, 600000);
const MAX_TUNNEL_ATTEMPTS = integerEnv("MAX_TUNNEL_ATTEMPTS", 5, 1, 8);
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

async function getTryCloudflareAuthoritativeServers() {
  // Resolve only the stable parent zone here. Do not query the newly issued
  // random hostname through recursive resolvers until its authoritative
  // records exist; an early NXDOMAIN can be negatively cached.
  const resolver = new Resolver();
  resolver.setServers(["1.1.1.1", "8.8.8.8"]);

  const names = await resolveWithTimeout(
    resolver,
    () => resolver.resolveNs("trycloudflare.com"),
    10000,
    "trycloudflare.com NS lookup"
  );
  const servers = [];

  for (const name of names) {
    const addressResolver = new Resolver();
    addressResolver.setServers(["1.1.1.1", "8.8.8.8"]);
    try {
      const addresses = await resolveWithTimeout(
        addressResolver,
        () => addressResolver.resolve4(name),
        10000,
        `authoritative nameserver address lookup (${name})`
      );
      if (addresses[0]) servers.push({ name, address: addresses[0] });
    } catch (error) {
      log(`Could not resolve authoritative nameserver ${name}: ${formatError(error)}`);
    }
  }

  if (servers.length === 0) {
    throw retryableTunnelError(
      "could not discover IPv4 addresses for trycloudflare.com authoritative nameservers",
      "dns-authority"
    );
  }

  return servers;
}

async function queryAuthoritativeHostname(host, server) {
  const checks = [
    ["A", "resolve4"],
    ["AAAA", "resolve6"],
    ["CNAME", "resolveCname"]
  ];
  const results = await Promise.all(checks.map(async ([type, method]) => {
    const resolver = new Resolver();
    resolver.setServers([server.address]);
    try {
      const records = await resolveWithTimeout(
        resolver,
        () => resolver[method](host),
        3500,
        `${server.name} ${type} lookup for ${host}`
      );
      return { type, records };
    } catch (error) {
      return { type, error: error.code || error.message };
    }
  }));

  const positive = results.some(result => Array.isArray(result.records) && result.records.length > 0);
  const transient = results.some(result =>
    ["ETIMEDOUT", "SERVFAIL", "ECONNREFUSED", "EAI_AGAIN"].includes(result.error)
  );
  return { server, positive, transient, results };
}

async function waitForAuthoritativeTunnelDNS(host, timeoutMs = AUTHORITATIVE_DNS_TIMEOUT_MS) {
  log(`Waiting for authoritative DNS publication of ${host}`);
  const servers = await getTryCloudflareAuthoritativeServers();
  log(`trycloudflare.com authoritative servers: ${servers.map(server => `${server.name} (${server.address})`).join(", ")}`);

  const deadline = Date.now() + timeoutMs;
  let lastStatus = [];
  let lastLogAt = 0;

  while (Date.now() < deadline) {
    lastStatus = await Promise.all(servers.map(server => queryAuthoritativeHostname(host, server)));

    // Require every discovered authority to publish the record. This avoids
    // accepting a hostname while one authoritative nameserver still answers
    // NXDOMAIN and could seed a negative cache at a recursive resolver.
    if (lastStatus.every(status => status.positive)) {
      log(`Authoritative DNS record is visible on all ${servers.length} nameserver(s)`);
      return;
    }

    const now = Date.now();
    if (now - lastLogAt >= 15000) {
      const summary = lastStatus.map(status => {
        const detail = status.positive
          ? "published"
          : status.transient
            ? "temporarily unavailable"
            : status.results.map(result => `${result.type}:${result.error || "no record"}`).join("/");
        return `${status.server.name}=${detail}`;
      }).join("; ");
      log(`Authoritative DNS is not ready yet: ${summary}`);
      lastLogAt = now;
    }

    await sleep(5000);
  }

  throw retryableTunnelError(
    `authoritative DNS for ${host} was not published within ${timeoutMs}ms; ${lastStatus.map(status => `${status.server.name}:${status.positive ? "ready" : "missing"}`).join(", ")}`,
    "dns-authority"
  );
}

async function diagnoseTunnelDNS(host) {
  // This diagnostic is deliberately delayed until authoritative DNS confirms
  // publication, so it cannot cache a premature NXDOMAIN for the random host.
  log(`DNS diagnostics after authoritative publication: ${host}`);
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

async function waitForPublicHealth(session, timeoutMs = PUBLIC_HEALTH_TIMEOUT_MS) {
  const deadline = Date.now() + timeoutMs;
  let attempt = 0;
  let lastError = "no response";
  let lastLogAt = 0;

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
      lastLogAt = now;
    }
    await sleep(3000);
  }

  const timeoutError = retryableTunnelError(
    `${session.publicUrl} did not become reachable within ${timeoutMs}ms; last error: ${lastError}`,
    "health"
  );
  throw timeoutError;
}

async function establishQuickTunnel(extraArgs) {
  const backoffMs = [60000, 120000, 240000];
  let lastError = null;

  for (let attempt = 1; attempt <= MAX_TUNNEL_ATTEMPTS; attempt++) {
    let session = null;
    try {
      session = await createQuickTunnelAttempt(extraArgs, attempt);
      log(`tunnel announced: ${session.publicUrl}`);
      await waitForAuthoritativeTunnelDNS(session.host);
      await diagnoseTunnelDNS(session.host);
      await waitForPublicHealth(session);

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
  const tunnel = await establishQuickTunnel(extraArgs);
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
