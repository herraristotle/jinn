/**
 * Same-origin and loopback authority checks for gateway requests. These are
 * the pure decision helpers — forwarded-header detection, Host/Origin
 * authority parsing, and the loopback-origin match that lets an
 * unauthenticated browser on the same machine be treated as the operator.
 * Split from api.ts so verification logic is separate from route handling
 * (api.ts keeps the impure rejection path that writes the response).
 */
import type { IncomingMessage as HttpRequest } from "node:http";
import type { JinnConfig } from "../shared/types.js";
import { shouldRequireGatewayAuth } from "./auth.js";
import { isLoopback } from "./hook-endpoint.js";

export const FORWARDED_REQUEST_HEADERS = new Set([
  "forwarded",
  "via",
  "x-forwarded-for",
  "x-forwarded-host",
  "x-forwarded-port",
  "x-forwarded-proto",
  "x-real-ip",
]);

export const PROXIED_OPERATOR_AUTH_ERROR =
  "operator authentication failed: this request reached the gateway through a proxy " +
  "(forwarded headers present) but the gateway has no auth configured, so it cannot be trusted as the operator. " +
  "Enable gateway auth (gateway.authRequired: true) and pair your device; same-origin operator trust does not apply to proxied requests.";

export type RequestAuthority = { hostname: string; port: number };

export function requestHeaderValues(req: Pick<HttpRequest, "headers" | "rawHeaders">, name: string): string[] {
  const lowerName = name.toLowerCase();
  if (Array.isArray(req.rawHeaders) && req.rawHeaders.length > 0) {
    const values: string[] = [];
    for (let index = 0; index < req.rawHeaders.length; index += 2) {
      if (req.rawHeaders[index]?.toLowerCase() === lowerName) values.push(req.rawHeaders[index + 1] ?? "");
    }
    return values;
  }
  const raw = req.headers[lowerName];
  if (Array.isArray(raw)) return raw;
  return typeof raw === "string" ? [raw] : [];
}

function singleRequestHeader(req: Pick<HttpRequest, "headers" | "rawHeaders">, name: string): string | undefined {
  const values = requestHeaderValues(req, name);
  if (values.length !== 1) return undefined;
  const value = values[0];
  return value === value.trim() && value.length > 0 ? value : undefined;
}

export function parseRequestAuthority(req: Pick<HttpRequest, "headers" | "rawHeaders">): RequestAuthority | undefined {
  const raw = singleRequestHeader(req, "host");
  if (!raw || raw.length > 255 || !/^[\x21-\x7e]+$/.test(raw) || /[%/@\\?#,]/.test(raw)) return undefined;

  let hostname: string;
  let rawPort: string | undefined;
  if (raw.startsWith("[")) {
    const match = /^\[([0-9a-f:.]+)\](?::([0-9]+))?$/i.exec(raw);
    if (!match) return undefined;
    hostname = match[1].toLowerCase();
    rawPort = match[2];
  } else {
    const match = /^([a-z0-9._-]+)(?::([0-9]+))?$/i.exec(raw);
    if (!match) return undefined;
    hostname = match[1].toLowerCase();
    rawPort = match[2];
  }
  if (!hostname || hostname.startsWith(".") || hostname.endsWith(".") || hostname.includes("..")) return undefined;

  const port = rawPort === undefined ? 80 : Number(rawPort);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) return undefined;
  try {
    const parsed = new URL(`http://${raw}`);
    if (parsed.username || parsed.password || parsed.pathname !== "/" || parsed.search || parsed.hash) return undefined;
  } catch {
    return undefined;
  }
  return { hostname, port };
}

function isLoopbackAuthorityHost(hostname: string): boolean {
  return isLoopback(hostname)
    || hostname === "::1"
    || hostname === "localhost"
    || hostname.endsWith(".localhost");
}

function authorityMatchesListener(authority: RequestAuthority, localAddress: string, localPort: number): boolean {
  if (authority.port !== localPort) return false;
  if (authority.hostname === "localhost" || authority.hostname.endsWith(".localhost")) return true;
  const normalizedLocalAddress = localAddress.toLowerCase().replace(/^::ffff:/, "");
  return authority.hostname === normalizedLocalAddress;
}

function originMatchesAuthority(origin: string, authority: RequestAuthority): boolean {
  try {
    const parsed = new URL(origin);
    const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
    const port = parsed.port ? Number(parsed.port) : 80;
    return parsed.protocol === "http:"
      && !parsed.username
      && !parsed.password
      && parsed.origin !== "null"
      && hostname === authority.hostname
      && port === authority.port;
  } catch {
    return false;
  }
}

function originMatchesLoopbackViteProxy(
  req: Pick<HttpRequest, "headers" | "rawHeaders">,
  origin: string,
  authority: RequestAuthority,
): boolean {
  try {
    const parsed = new URL(origin);
    const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
    if (parsed.protocol !== "http:"
      || parsed.username
      || parsed.password
      || parsed.origin === "null"
      || !isLoopbackAuthorityHost(hostname)
      || hostname !== authority.hostname) return false;

    // Vite's loopback changeOrigin proxy rewrites Host to the gateway listener
    // while preserving the browser-facing Origin and Referer ports. Require both
    // browser headers to agree on that exact loopback origin; forwarding headers,
    // external origins, non-loopback sockets, and auth-enabled gateways have
    // already failed closed above.
    const referer = singleRequestHeader(req, "referer");
    return !!referer && new URL(referer).origin === parsed.origin;
  } catch {
    return false;
  }
}

export function isSameOriginBrowserRequest(
  req: Pick<HttpRequest, "headers" | "rawHeaders" | "socket">,
  config: Pick<JinnConfig, "gateway">,
): boolean {
  if (shouldRequireGatewayAuth(config)) return false;
  const socket = req.socket;
  if (!socket || !isLoopback(socket.remoteAddress) || !isLoopback(socket.localAddress)) return false;
  if (typeof socket.localPort !== "number") return false;
  if ([...FORWARDED_REQUEST_HEADERS].some((name) => requestHeaderValues(req, name).length > 0)) return false;

  const authority = parseRequestAuthority(req);
  if (!authority
    || !isLoopbackAuthorityHost(authority.hostname)
    || !authorityMatchesListener(authority, socket.localAddress!, socket.localPort)) return false;

  const fetchSite = singleRequestHeader(req, "sec-fetch-site");
  const fetchMode = singleRequestHeader(req, "sec-fetch-mode");
  const fetchDest = singleRequestHeader(req, "sec-fetch-dest");
  const upgrade = singleRequestHeader(req, "upgrade")?.toLowerCase();
  const expectedMode = upgrade === "websocket" ? "websocket" : "cors";
  if (fetchSite !== "same-origin" || fetchMode !== expectedMode || fetchDest !== "empty") return false;

  const origins = requestHeaderValues(req, "origin");
  if (origins.length > 1 || (upgrade === "websocket" && origins.length !== 1)) return false;
  return origins.length === 0
    || originMatchesAuthority(origins[0], authority)
    || (upgrade !== "websocket" && originMatchesLoopbackViteProxy(req, origins[0], authority));
}

export function isPublicIdentifiedCallerRoute(method: string, pathname: string): boolean {
  // Public liveness/bootstrap: safe summary used to discover whether the gateway is up.
  if (method === "GET" && pathname === "/api/status") return true;
  return false;
}

export function allowsUnauthenticatedMutation(method: string, pathname: string): boolean {
  if (method !== "POST") return false;
  return pathname === "/api/auth/bootstrap"
    || pathname === "/api/auth/pairing-challenges"
    || pathname === "/api/auth/pairing-codes"
    || pathname === "/api/auth/pair"
    || pathname === "/api/auth/logout"
    || pathname === "/api/internal/hook";
}
