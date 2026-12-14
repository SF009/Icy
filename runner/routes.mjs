// Shared inbound layout: the public WebSocket path (served by the relay) and
// the local Xray port behind it.
//
// The paths deliberately avoid protocol names: the Cloudflare edge answers 403
// for some of them (e.g. "/vmess") before the request ever reaches the runner.

export const VLESS = { path: "/ws", port: 10001 };
export const VMESS = { path: "/ws2", port: 10002 };

export const ROUTES = {
  [VLESS.path]: `ws://127.0.0.1:${VLESS.port}`,
  [VMESS.path]: `ws://127.0.0.1:${VMESS.port}`
};
