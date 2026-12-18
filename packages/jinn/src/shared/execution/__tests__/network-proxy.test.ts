import http from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { isAllowedHost, parseAllowlist, startAllowlistProxy } from "../network-proxy.js";

const servers: http.Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
});

describe("allowlist rules", () => {
  it("matches exact hosts and wildcard subdomains, never the wildcard apex", () => {
    const rules = parseAllowlist(["api.example.com", "*.openai.com"]);
    expect(isAllowedHost(rules, "api.example.com")).toBe(true);
    expect(isAllowedHost(rules, "API.EXAMPLE.COM.")).toBe(true);
    expect(isAllowedHost(rules, "foo.openai.com")).toBe(true);
    expect(isAllowedHost(rules, "openai.com")).toBe(false);
    expect(isAllowedHost(rules, "evilopenai.com")).toBe(false);
  });

  it("refuses URLs and malformed hosts instead of silently allowing them", () => {
    expect(() => parseAllowlist(["https://example.com"])).toThrow(/host name/);
    expect(() => parseAllowlist(["*.example.com/path"])).toThrow(/host name/);
  });

  it("pins a rule to a port when the operator names one", () => {
    const rules = parseAllowlist(["api.example.com:8443"]);
    expect(isAllowedHost(rules, "api.example.com", 8443)).toBe(true);
    expect(isAllowedHost(rules, "api.example.com", 443)).toBe(false);
    expect(isAllowedHost(rules, "api.example.com")).toBe(false);
  });
});

describe("allowlist proxy", () => {
  it("forwards an allowed absolute request and refuses another host", async () => {
    const target = http.createServer((_request, response) => response.end("ok"));
    servers.push(target);
    await new Promise<void>((resolve) => target.listen(0, "127.0.0.1", () => resolve()));
    const address = target.address();
    if (!address || typeof address === "string") throw new Error("target did not bind");
    const proxy = await startAllowlistProxy(["127.0.0.1"]);
    try {
      const port = Number(new URL(proxy.url).port);
      const allowed = await request(port, `http://127.0.0.1:${address.port}/`);
      expect(allowed.status).toBe(200);
      expect(allowed.body).toBe("ok");

      const denied = await request(port, "http://example.invalid/");
      expect(denied.status).toBe(403);
    } finally {
      await proxy.close();
    }
  });
});

function request(proxyPort: number, target: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const request = http.request({ host: "127.0.0.1", port: proxyPort, path: target }, (response) => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk: Buffer) => chunks.push(chunk));
      response.on("end", () => resolve({ status: response.statusCode ?? 0, body: Buffer.concat(chunks).toString() }));
    });
    request.on("error", reject);
    request.end();
  });
}
