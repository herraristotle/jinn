/**
 * Gateway-side HTTP(S) allowlist proxy for execution targets.
 *
 * The proxy is deliberately small: it accepts absolute-form HTTP requests and
 * CONNECT tunnels, checks the destination host against the configured rules,
 * and forwards the bytes. It never terminates TLS, so model credentials stay in
 * the client's TLS session.
 *
 * A proxy is cooperative: a process that ignores the proxy environment can open
 * a direct socket. That limitation is documented on the execution contract; the
 * `deny` network mode is the enforceable offline boundary.
 */
import http from "node:http";
import https from "node:https";
import net from "node:net";
import type { Duplex } from "node:stream";
import type { NetworkConfig } from "./types.js";

export interface AllowlistProxy {
  url: string;
  close(): Promise<void>;
}

export interface Rule {
  host: string;
  wildcard: boolean;
  /** Optional destination port; unset permits any port. */
  port?: number;
}

const PROXY_TIMEOUT_MS = 10 * 60_000;

export async function startAllowlistProxy(allow: readonly string[]): Promise<AllowlistProxy> {
  const rules = parseAllowlist(allow);
  if (rules.length === 0) throw new Error("An allowlist proxy requires at least one host name.");

  const server = http.createServer((request, response) => {
    forwardRequest(rules, request, response);
  });
  server.on("connect", (request, socket, head) => {
    forwardConnect(rules, request, socket, head);
  });
  server.on("clientError", (_error, socket) => {
    if (socket.writable) socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    await closeServer(server);
    throw new Error("The allowlist proxy did not bind a TCP port.");
  }

  return {
    url: `http://127.0.0.1:${address.port}`,
    close: () => closeServer(server),
  };
}

const sharedProxies = new Map<string, Promise<AllowlistProxy>>();

/**
 * One proxy per allowlist: identical rules share a listener across concurrent
 * turns instead of each turn binding its own port.
 */
export async function sharedAllowlistProxy(network: NetworkConfig): Promise<AllowlistProxy> {
  const allow = [...(network.allow ?? [])].sort();
  if (allow.length === 0) throw new Error('execution.network.mode "allowlist" requires execution.network.allow.');
  const key = allow.join("\n");
  let proxy = sharedProxies.get(key);
  if (!proxy) {
    proxy = startAllowlistProxy(allow);
    sharedProxies.set(key, proxy);
    proxy.catch(() => sharedProxies.delete(key));
  }
  return proxy;
}

/** Validate and normalize the operator's rules; throws with the bad entry. */
export function parseAllowlist(allow: readonly string[]): Rule[] {
  const seen = new Set<string>();
  const rules: Rule[] = [];
  for (const raw of allow) {
    const rule = parseRule(raw);
    const key = `${rule.wildcard ? "*." : ""}${rule.host}${rule.port === undefined ? "" : `:${rule.port}`}`;
    if (seen.has(key)) continue;
    seen.add(key);
    rules.push(rule);
  }
  return rules;
}

function parseRule(raw: string): Rule {
  const value = raw.trim().toLowerCase().replace(/\.$/, "");
  assertRuleShape(value, raw);
  const portMatch = /^(.*):(\d+)$/.exec(value);
  const hostPart = portMatch ? portMatch[1]! : value;
  const port = portMatch ? parsePort(portMatch[2]!, raw) : undefined;
  const { host, wildcard } = parseHost(hostPart, raw);
  return { host, wildcard, ...(port === undefined ? {} : { port }) };
}

function assertRuleShape(value: string, raw: string): void {
  if (!value) throw new Error("A network allowlist entry is empty.");
  if (value.includes("://") || value.includes("/") || value.includes("@")) {
    throw new Error(`Network allowlist entry "${raw}" must be a host name, optionally with ":port".`);
  }
}

function parseHost(hostPart: string, raw: string): { host: string; wildcard: boolean } {
  const wildcard = hostPart.startsWith("*.");
  const host = wildcard ? hostPart.slice(2) : hostPart;
  if (!host || !/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/.test(host) || host.includes("..")) {
    throw new Error(`Network allowlist entry "${raw}" is not a valid host name.`);
  }
  return { host, wildcard };
}

function parsePort(value: string, raw: string): number {
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Network allowlist entry "${raw}" has an invalid port.`);
  }
  return port;
}

export function isAllowedHost(rules: readonly Rule[], hostname: string, port?: number): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, "");
  return rules.some((rule) => {
    if (rule.port !== undefined && rule.port !== port) return false;
    return rule.wildcard
      ? host.endsWith(`.${rule.host}`) && host.length > rule.host.length + 1
      : host === rule.host;
  });
}

function forwardRequest(rules: readonly Rule[], request: http.IncomingMessage, response: http.ServerResponse): void {
  const target = parseRequestTarget(rules, request, response);
  if (!target) return;
  const headers = forwardHeaders(request, target);
  const transport = target.protocol === "https:" ? https : http;
  const upstream = transport.request({
    protocol: target.protocol,
    hostname: target.hostname,
    port: target.port || undefined,
    method: request.method,
    path: `${target.pathname}${target.search}`,
    headers,
    timeout: PROXY_TIMEOUT_MS,
  }, (upstreamResponse) => {
    response.writeHead(upstreamResponse.statusCode ?? 502, upstreamResponse.headers);
    upstreamResponse.pipe(response);
  });
  upstream.on("timeout", () => upstream.destroy(new Error("upstream timeout")));
  upstream.on("error", (error) => {
    if (!response.headersSent) writeError(response, 502, "upstream_error", error.message);
    else response.destroy(error);
  });
  request.pipe(upstream);
}

function parseRequestTarget(rules: readonly Rule[], request: http.IncomingMessage, response: http.ServerResponse): URL | undefined {
  let target: URL;
  try {
    target = new URL(request.url ?? "");
  } catch {
    writeError(response, 400, "invalid_request_url", "The proxy requires an absolute request URL.");
    return undefined;
  }
  if (target.protocol !== "http:" && target.protocol !== "https:") {
    writeError(response, 400, "unsupported_protocol", "Only http and https requests are proxied.");
    return undefined;
  }
  const targetPort = Number(target.port) || (target.protocol === "https:" ? 443 : 80);
  if (!isAllowedHost(rules, target.hostname, targetPort)) {
    writeError(response, 403, "host_not_allowed", `Host ${target.hostname} is not on the execution allowlist.`);
    return undefined;
  }
  return target;
}

function forwardHeaders(request: http.IncomingMessage, target: URL): Record<string, string | string[]> {
  const headers = { ...request.headers, host: target.host } as Record<string, string | string[] | undefined>;
  for (const key of ["proxy-connection", "proxy-authorization", "connection", "keep-alive", "te", "trailer", "transfer-encoding", "upgrade"]) {
    delete headers[key];
  }
  return headers as Record<string, string | string[]>;
}

function forwardConnect(rules: readonly Rule[], request: http.IncomingMessage, socket: Duplex, head: Buffer): void {
  const [hostname, portText] = splitHostPort(request.url ?? "");
  const port = Number(portText);
  if (!hostname || !Number.isInteger(port) || port < 1 || port > 65535) {
    socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
    return;
  }
  if (!isAllowedHost(rules, hostname, port)) {
    socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
    return;
  }

  const upstream = net.connect({ host: hostname, port });
  upstream.setTimeout(PROXY_TIMEOUT_MS);
  const close = () => {
    socket.destroy();
    upstream.destroy();
  };
  upstream.once("connect", () => {
    socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    if (head.length > 0) upstream.write(head);
    socket.pipe(upstream);
    upstream.pipe(socket);
  });
  upstream.on("timeout", () => upstream.destroy(new Error("upstream timeout")));
  upstream.on("error", close);
  socket.on("error", close);
  socket.on("close", close);
}

function splitHostPort(value: string): [string, string] {
  const trimmed = value.trim();
  const ipv6 = /^\[([^\]]+)\]:(\d+)$/.exec(trimmed);
  if (ipv6) return [ipv6[1]!, ipv6[2]!];
  const index = trimmed.lastIndexOf(":");
  if (index <= 0) return [trimmed, ""];
  return [trimmed.slice(0, index), trimmed.slice(index + 1)];
}

function writeError(response: http.ServerResponse, status: number, code: string, message: string): void {
  const body = JSON.stringify({ error: code, message });
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    connection: "close",
  });
  response.end(body);
}

function closeServer(server: http.Server): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()));
}
