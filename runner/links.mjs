// Builds client-side share links for the inbounds exposed by the runner.
// Pure functions: no I/O, safe to import from tests or other scripts.

const TLS_PORT = 443;

function query(params) {
  // URLSearchParams percent-encodes the WebSocket path ("/x" -> "%2Fx"),
  // which is what v2rayNG / Hiddify / Streisand / V2Box expect.
  return new URLSearchParams(params).toString();
}

/**
 * VLESS over WebSocket + TLS (TLS is terminated by the Cloudflare edge,
 * so the runner itself only speaks plain WebSocket).
 */
export function vlessLink({ uuid, host, path, name }) {
  const params = query({
    encryption: "none",
    security: "tls",
    sni: host,
    fp: "chrome",
    type: "ws",
    host,
    path
  });
  return `vless://${uuid}@${host}:${TLS_PORT}?${params}#${encodeURIComponent(name)}`;
}

/** VMess over WebSocket + TLS, base64-encoded JSON payload. */
export function vmessLink({ uuid, host, path, name }) {
  const payload = {
    v: "2",
    ps: name,
    add: host,
    port: String(TLS_PORT),
    id: uuid,
    aid: "0",
    scy: "auto",
    net: "ws",
    type: "none",
    host,
    path,
    tls: "tls",
    sni: host,
    alpn: "h2,http/1.1",
    fp: "chrome"
  };
  return `vmess://${Buffer.from(JSON.stringify(payload), "utf8").toString("base64")}`;
}

/** Base64 subscription body: one share link per line, no trailing newline. */
export function subscriptionBody(links) {
  return Buffer.from(links.map(link => link.uri).join("\n"), "utf8").toString("base64");
}

/** Full link set for one public hostname. */
export function buildLinks({ uuid, host, vlessPath, vmessPath, tag }) {
  const links = [
    { name: `${tag} · VLESS`, protocol: "vless", uri: vlessLink({ uuid, host, path: vlessPath, name: `${tag} · VLESS` }) },
    { name: `${tag} · VMess`, protocol: "vmess", uri: vmessLink({ uuid, host, path: vmessPath, name: `${tag} · VMess` }) }
  ];
  return { links, subscription: subscriptionBody(links) };
}
