import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import type { JinnConfig } from "../../shared/types.js";

// Same seam as org.test.ts: org.ts resolves its org dir at CALL time from
// resolveJinnHome(), so the home is what the fixtures swap.
let tmpHome: string;

vi.mock("../../shared/paths.js", () => ({
  resolveJinnHome: () => tmpHome,
}));

vi.mock("../../shared/logger.js", () => ({
  logger: {
    warn: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    error: vi.fn(),
  },
}));

// The scan is spied on, not replaced: the read-after-write cases need the real
// walk, and the cache cases need to count how often it happens.
vi.mock("../org.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../org.js")>();
  return { ...actual, scanOrg: vi.fn(actual.scanOrg) };
});

import { logger } from "../../shared/logger.js";
import { scanOrg } from "../org.js";
import { orgRegistry, readOrg, refreshOrg, resetOrgRegistryForTests } from "../org-registry.js";

const scan = vi.mocked(scanOrg);

function writeEmployee(name: string, department = "platform"): void {
  const dir = path.join(tmpHome, "org", department);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, `${name}.yaml`),
    `name: ${name}\ndepartment: ${department}\npersona: You run the ${department} work.\n`,
    "utf-8",
  );
}

function configFor(engine: string, model: string): JinnConfig {
  return { engines: { default: engine, [engine]: { model } } } as unknown as JinnConfig;
}

beforeEach(() => {
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "org-registry-test-"));
  fs.mkdirSync(path.join(tmpHome, "org"), { recursive: true });
  resetOrgRegistryForTests();
  scan.mockClear();
  vi.mocked(logger.warn).mockClear();
});

afterEach(() => {
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

describe("scanOrg — binding defaults", () => {
  it("resolves an omitted engine/model from config instead of hardcoding claude/sonnet", () => {
    writeEmployee("alpha");

    expect(scanOrg(configFor("codex", "gpt-custom")).get("alpha")).toMatchObject({
      engine: "codex",
      model: "gpt-custom",
      role: "general",
    });
  });

  it("parses an explicit role", () => {
    fs.mkdirSync(path.join(tmpHome, "org", "exec"), { recursive: true });
    fs.writeFileSync(
      path.join(tmpHome, "org", "exec", "ceo.yaml"),
      `name: ceo\ndepartment: exec\nrole: ceo\npersona: Runs the company.\n`,
      "utf-8",
    );

    expect(scanOrg().get("ceo")?.role).toBe("ceo");
  });

  it("leaves the model undefined when the engine pins none, so the CLI default applies", () => {
    writeEmployee("alpha");
    const config = { engines: { default: "codex", codex: {} } } as unknown as JinnConfig;

    const employee = scanOrg(config).get("alpha");
    expect(employee?.engine).toBe("codex");
    expect(employee?.model).toBeUndefined();
  });
});

describe("scanOrg — removed fields", () => {
  it("warns and ignores rank and orgRoot instead of silently reshaping the hierarchy", () => {
    fs.mkdirSync(path.join(tmpHome, "org", "platform"), { recursive: true });
    fs.writeFileSync(
      path.join(tmpHome, "org", "platform", "legacy.yaml"),
      `name: legacy\ndepartment: platform\nrank: senior\norgRoot: true\npersona: Legacy employee.\n`,
      "utf-8",
    );

    const employee = scanOrg().get("legacy");
    expect(employee).not.toHaveProperty("rank");
    expect(employee).not.toHaveProperty("orgRoot");
    expect(vi.mocked(logger.warn)).toHaveBeenCalledWith(expect.stringContaining(`"rank"`));
    expect(vi.mocked(logger.warn)).toHaveBeenCalledWith(expect.stringContaining(`"orgRoot"`));
  });
});

describe("readOrg — caching", () => {
  it("serves the second read from cache and rescans only on refresh", () => {
    writeEmployee("alpha");

    expect(readOrg().registry.has("alpha")).toBe(true);
    expect(scan).toHaveBeenCalledTimes(1);

    readOrg();
    orgRegistry();
    expect(scan).toHaveBeenCalledTimes(1);

    refreshOrg();
    expect(scan).toHaveBeenCalledTimes(2);
  });

  it("rescans when the config reference changes so system employees match it", () => {
    const claude = configFor("claude", "opus");
    const codex = configFor("codex", "gpt-custom");

    expect(readOrg(claude).registry.get("todo-dispatcher")).toMatchObject({
      engine: "claude",
      model: "opus",
    });
    expect(readOrg(codex).registry.get("todo-dispatcher")).toMatchObject({
      engine: "codex",
      model: "gpt-custom",
    });
    // The config-less form must not be served the config-derived answer.
    expect(readOrg().registry.get("todo-dispatcher")).toMatchObject({
      engine: "claude",
      model: "sonnet",
    });
    expect(scan).toHaveBeenCalledTimes(3);
  });
});

describe("readOrg — a failing scan", () => {
  it("keeps the last known good roster and names the reason", () => {
    writeEmployee("alpha");
    const good = readOrg();
    expect(good.registry.has("alpha")).toBe(true);
    expect(good.error).toBeUndefined();

    scan.mockImplementationOnce(() => {
      throw new Error("org dir unreadable");
    });
    const degraded = refreshOrg();

    expect(degraded.error).toBe("org dir unreadable");
    expect(degraded.registry.has("alpha")).toBe(true);
    expect(degraded.registry).toBe(good.registry);
  });

  it("retries on the next read rather than serving the degraded cache forever", () => {
    writeEmployee("alpha");
    readOrg();

    scan.mockImplementationOnce(() => {
      throw new Error("transient");
    });
    expect(refreshOrg().error).toBe("transient");

    scan.mockClear();
    const recovered = readOrg();
    expect(scan).toHaveBeenCalledTimes(1);
    expect(recovered.error).toBeUndefined();
    expect(recovered.registry.has("alpha")).toBe(true);
  });
});

describe("readOrg — read after write", () => {
  it("sees an employee written after the first read once the owner is refreshed", () => {
    writeEmployee("alpha");
    expect(readOrg().registry.has("beta")).toBe(false);

    writeEmployee("beta", "growth");
    // Still the cached answer — the write has to be announced.
    expect(readOrg().registry.has("beta")).toBe(false);

    refreshOrg();
    expect(readOrg().registry.get("beta")).toMatchObject({ department: "growth" });
  });
});
