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

/** A Host value must be printable ASCII with no URL-structural characters. */
function isAllowedHostHeader(raw: string): boolean {
  return raw.length <= 255 && /^[\x21-\x7e]+$/.test(raw) && !/[%/@\\?#,]/.test(raw);
}

/** Split `hostname[:port]`, including the bracketed IPv6 form, without validating it. */
function splitAuthorityHost(raw: string): { hostname: string; rawPort: string | undefined } | undefined {
  const bracketed = raw.startsWith("[");
  const match = bracketed
    ? /^\[([0-9a-f:.]+)\](?::([0-9]+))?$/i.exec(raw)
    : /^([a-z0-9._-]+)(?::([0-9]+))?$/i.exec(raw);
  if (!match) return undefined;
  return { hostname: match[1].toLowerCase(), rawPort: match[2] };
}

/** Reject an empty label or leading/trailing dots: `..`, `.x`, `x.` are not hostnames. */
function isWellFormedHostname(hostname: string): boolean {
  return hostname.length > 0
    && !hostname.startsWith(".")
    && !hostname.endsWith(".")
    && !hostname.includes("..");
}

function parseHostPort(rawPort: string | undefined): number | undefined {
  const port = rawPort === undefined ? 80 : Number(rawPort);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) return undefined;
  return port;
}

/** A Host value must round-trip as a bare authority: no credentials, path, query, or fragment. */
function parsesAsAuthorityUrl(raw: string): boolean {
  try {
    const parsed = new URL(`http://${raw}`);
    return !parsed.username && !parsed.password && parsed.pathname === "/" && !parsed.search && !parsed.hash;
  } catch {
    return false;
  }
}

export function parseRequestAuthority(req: Pick<HttpRequest, "headers" | "rawHeaders">): RequestAuthority | undefined {
  const raw = singleRequestHeader(req, "host");
  if (!raw || !isAllowedHostHeader(raw)) return undefined;
  const split = splitAuthorityHost(raw);
  if (!split) return undefined;
  if (!isWellFormedHostname(split.hostname)) return undefined;
  const port = parseHostPort(split.rawPort);
  if (port === undefined) return undefined;
  if (!parsesAsAuthorityUrl(raw)) return undefined;
  return { hostname: split.hostname, port };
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

/** The transport must be a loopback socket carrying no forwarded (proxy) headers. */
function hasLoopbackTransport(req: Pick<HttpRequest, "headers" | "rawHeaders" | "socket">): boolean {
  const socket = req.socket;
  if (!socket || !isLoopback(socket.remoteAddress) || !isLoopback(socket.localAddress)) return false;
  if (typeof socket.localPort !== "number") return false;
  return ![...FORWARDED_REQUEST_HEADERS].some((name) => requestHeaderValues(req, name).length > 0);
}

/**
 * The browser must identify a same-origin fetch with an empty destination; a
 * websocket upgrade declares mode "websocket" instead, which is the mode the
 * caller must have asked for.
 */
function hasExpectedFetchHeaders(
  req: Pick<HttpRequest, "headers" | "rawHeaders">,
  expectedMode: string,
): boolean {
  const site = singleRequestHeader(req, "sec-fetch-site");
  const mode = singleRequestHeader(req, "sec-fetch-mode");
  const dest = singleRequestHeader(req, "sec-fetch-dest");
  return site === "same-origin" && mode === expectedMode && dest === "empty";
}

/** Origin must appear exactly once for a websocket upgrade, and agree with the listener otherwise. */
function acceptOrigins(
  req: Pick<HttpRequest, "headers" | "rawHeaders">,
  authority: RequestAuthority,
  upgrade: string | undefined,
): boolean {
  const origins = requestHeaderValues(req, "origin");
  if (origins.length > 1 || (upgrade === "websocket" && origins.length !== 1)) return false;
  return origins.length === 0
    || originMatchesAuthority(origins[0], authority)
    || (upgrade !== "websocket" && originMatchesLoopbackViteProxy(req, origins[0], authority));
}

export function isSameOriginBrowserRequest(
  req: Pick<HttpRequest, "headers" | "rawHeaders" | "socket">,
  config: Pick<JinnConfig, "gateway">,
): boolean {
  if (shouldRequireGatewayAuth(config)) return false;
  if (!hasLoopbackTransport(req)) return false;
  const authority = parseRequestAuthority(req);
  if (!authority
    || !isLoopbackAuthorityHost(authority.hostname)
    || !authorityMatchesListener(authority, req.socket.localAddress!, req.socket.localPort!)) return false;
  const upgrade = singleRequestHeader(req, "upgrade")?.toLowerCase();
  const expectedMode = upgrade === "websocket" ? "websocket" : "cors";
  if (!hasExpectedFetchHeaders(req, expectedMode)) return false;
  return acceptOrigins(req, authority, upgrade);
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
