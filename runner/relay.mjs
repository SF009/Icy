// Public front door of the runner. Cloudflared points at this server; it
//  - routes WebSocket upgrades by path to the local Xray inbounds,
//  - serves the subscription body (/sub) and the link list (/links.json),
//  - exposes /healthz for the workflow's readiness checks.
//
// Derived from the relay used by the hosted-terminal project: same
// upgrade-routing + health-endpoint shape, minus the token gate (the tunnel
// URL is the credential, and the UUID inside the config is the client auth).

import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { WebSocketServer, WebSocket } from "ws";
import { ROUTES } from "./routes.mjs";

const HOST = process.env.RELAY_HOST || "127.0.0.1";
const PORT = Number(process.env.RELAY_PORT || 8080);
const LINKS_FILE = process.env.LINKS_FILE || path.join(process.cwd(), "runtime", "links.json");
const MAX_CLIENTS = Number(process.env.RELAY_MAX_CLIENTS || 64);

const metrics = {
  startedAt: new Date().toISOString(),
  upgrades: 0,
  rejected: 0,
  upstreamOpen: 0,
  upstreamErrors: 0,
  bytesClientToUpstream: 0,
  bytesUpstreamToClient: 0,
  lastError: null
};

function readLinks() {
  try {
    return JSON.parse(fs.readFileSync(LINKS_FILE, "utf8"));
  } catch {
    return null;
  }
}

function send(res, status, body, type) {
  res.writeHead(status, { "content-type": type, "cache-control": "no-store" });
  res.end(body);
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);

  if (url.pathname === "/healthz") {
    send(res, 200, JSON.stringify({ ok: true, service: "config-relay", routes: Object.keys(ROUTES), clients: wss.clients.size, metrics }), "application/json");
    return;
  }

  if (url.pathname === "/links.json") {
    const state = readLinks();
    send(res, state ? 200 : 503, JSON.stringify(state ?? { status: "starting" }), "application/json");
    return;
  }

  if (url.pathname === "/sub") {
    const state = readLinks();
    if (!state?.subscription) {
      send(res, 503, "not ready\n", "text/plain; charset=utf-8");
      return;
    }
    // Subscription clients expect plain base64 with no wrapping.
    send(res, 200, state.subscription, "text/plain; charset=utf-8");
    return;
  }

  send(res, 404, "not found\n", "text/plain; charset=utf-8");
});

const wss = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024, perMessageDeflate: false });

server.on("upgrade", (req, socket, head) => {
  metrics.upgrades++;
  let url;
  try {
    url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
  } catch {
    metrics.rejected++;
    socket.destroy();
    return;
  }

  const upstreamBase = ROUTES[url.pathname];
  if (!upstreamBase) {
    metrics.rejected++;
    socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
    socket.destroy();
    return;
  }

  if (wss.clients.size >= MAX_CLIENTS) {
    metrics.rejected++;
    socket.write("HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n");
    socket.destroy();
    return;
  }

  console.log(`WS_UPGRADE path=${url.pathname} clients=${wss.clients.size}`);
  wss.handleUpgrade(req, socket, head, client => wss.emit("connection", client, req, url.pathname));
});

wss.on("connection", (client, _req, pathname) => {
  // Xray matches the configured WebSocket path, so it is appended to the
  // upstream URL as-is.
  const upstream = new WebSocket(`${ROUTES[pathname]}${pathname}`, { perMessageDeflate: false, handshakeTimeout: 10000 });
  let closed = false;

  const closeBoth = (code = 1000, reason = "") => {
    if (closed) return;
    closed = true;
    if (client.readyState <= WebSocket.OPEN) try { client.close(code, reason); } catch {}
    if (upstream.readyState <= WebSocket.OPEN) try { upstream.close(code, reason); } catch {}
  };

  upstream.on("open", () => {
    metrics.upstreamOpen++;
    console.log(`WS_UPSTREAM_OPEN path=${pathname}`);
  });
  upstream.on("message", (data, isBinary) => {
    metrics.bytesUpstreamToClient += data.length ?? Buffer.byteLength(String(data));
    if (client.readyState === WebSocket.OPEN) client.send(data, { binary: isBinary });
  });
  upstream.on("unexpected-response", (_r, response) => {
    metrics.upstreamErrors++;
    metrics.lastError = `HTTP ${response.statusCode} from xray upstream`;
    response.resume();
    closeBoth(1011, "upstream handshake rejected");
  });
  upstream.on("close", (code, reason) => closeBoth(code || 1000, reason?.toString() || "upstream closed"));
  upstream.on("error", error => {
    metrics.upstreamErrors++;
    metrics.lastError = `upstream: ${error.message}`;
    closeBoth(1011, "upstream error");
  });

  client.on("message", (data, isBinary) => {
    metrics.bytesClientToUpstream += data.length ?? Buffer.byteLength(String(data));
    if (upstream.readyState === WebSocket.OPEN) upstream.send(data, { binary: isBinary });
  });
  client.on("close", (code, reason) => closeBoth(code || 1000, reason?.toString() || "client closed"));
  client.on("error", error => {
    metrics.lastError = `client: ${error.message}`;
    closeBoth(1011, "client error");
  });
});

server.listen(PORT, HOST, () => {
  console.log(`config relay listening on ${HOST}:${PORT}`);
  console.log(`routes: ${Object.keys(ROUTES).join(", ")}  diagnostics: /healthz /links.json /sub`);
});

function shutdown(signal) {
  console.log(`${signal}: shutting down relay`);
  for (const client of wss.clients) client.close(1001, "relay shutting down");
  wss.close(() => server.close(() => process.exit(0)));
  setTimeout(() => process.exit(0), 2000).unref();
}
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
