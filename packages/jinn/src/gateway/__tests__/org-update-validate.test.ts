import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import yaml from "js-yaml";
import type { JinnConfig, Employee } from "../../shared/types.js";

let tmpDir: string;

vi.mock("../../shared/paths.js", () => ({
  // PLA-56: org.ts resolves <home>/org at call time, so the seam is tmpDir's parent.
  resolveJinnHome: () => path.dirname(tmpDir),
}));

vi.mock("../../shared/logger.js", () => ({
  logger: {
    warn: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    error: vi.fn(),
  },
}));

import { updateEmployeeYaml, validateEmployeeUpdate } from "../org.js";
import { getModelRegistry, invalidateModelRegistry } from "../../shared/models.js";

function writeYaml(subdir: string, filename: string, content: string) {
  const dir = path.join(tmpDir, subdir);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, filename), content, "utf-8");
}

function readYaml(subdir: string, filename: string): any {
  return yaml.load(fs.readFileSync(path.join(tmpDir, subdir, filename), "utf-8"));
}

// Minimal config with two claude models so we can exercise valid/invalid model changes.
const testConfig = {
  engines: { default: "claude" },
  models: {
    claude: {
      default: "opus",
      models: [
        { id: "opus", supportsEffort: true, effortLevels: ["low", "medium", "high"] },
        { id: "sonnet", supportsEffort: true, effortLevels: ["low", "medium", "high"] },
      ],
    },
  },
} as unknown as JinnConfig;

function emp(overrides: Partial<Employee> = {}): Employee {
  return {
    name: "dev",
    displayName: "Dev",
    department: "platform",
    engine: "claude",
    model: "opus",
    persona: "A developer",
    ...overrides,
  };
}

beforeEach(() => {
  tmpDir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "org-update-test-")), "org");
  fs.mkdirSync(tmpDir, { recursive: true });
});

afterEach(() => {
  fs.rmSync(path.dirname(tmpDir), { recursive: true, force: true });
});
describe("validateEmployeeUpdate", () => {
  // First registry build probes PATH for every engine. On WSL that can exceed
  // the 30s per-test budget when the machine is loaded, so pay it once here
  // with an explicit hook budget instead of racing the first validation test.
  beforeAll(() => {
    getModelRegistry(testConfig);
  }, 120_000);

  beforeEach(() => {
    // Tests pass different model configs; the registry cache is keyed by
    // invalidation, not config identity.
    invalidateModelRegistry();
  });

  it("accepts a valid multi-field update and returns coerced updates", () => {
    const r = validateEmployeeUpdate(testConfig, emp(), {
      displayName: "New Name",
      role: "ceo",
      model: "sonnet",
      effortLevel: "high",
      persona: "Fresh persona",
    });
    expect(r.ok).toBe(true);
    expect(r.updates).toMatchObject({
      displayName: "New Name",
      role: "ceo",
      model: "sonnet",
      effortLevel: "high",
      persona: "Fresh persona",
    });
  });

  it("rejects the immutable name field", () => {
    const r = validateEmployeeUpdate(testConfig, emp(), { name: "renamed" });
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/name/i);
  });

  it("rejects unknown keys", () => {
    const r = validateEmployeeUpdate(testConfig, emp(), { bogusField: 1 } as any);
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/bogusField|unknown/i);
  });

  it("rejects a blank or overlong role", () => {
    expect(validateEmployeeUpdate(testConfig, emp(), { role: "   " }).ok).toBe(false);
    expect(validateEmployeeUpdate(testConfig, emp(), { role: "x".repeat(65) }).ok).toBe(false);
  });

  it("accepts role:null as a request to clear it", () => {
    writeYaml("platform", "clear-role.yaml", `
name: clear-role
role: ceo
persona: Keep me
`);
    const result = updateEmployeeYaml("clear-role", { role: null });
    expect(result).toBe(true);
    expect(readYaml("platform", "clear-role.yaml").role).toBeUndefined();
  });

  it("accepts title:null as a request to clear it", () => {
    writeYaml("platform", "clear-title.yaml", `
name: clear-title
title: Temporary
persona: Keep me
`);
    const result = updateEmployeeYaml("clear-title", { title: null });
    expect(result).toBe(true);
    const data = readYaml("platform", "clear-title.yaml");
    expect(data.title).toBeUndefined();
    expect(data.persona).toBe("Keep me");
  });

  it("rejects unknown skill names", () => {
    const r = validateEmployeeUpdate(testConfig, emp(), { skills: ["definitely-not-installed"] });
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/unknown skill/i);
  });

  it("accepts an empty skills list as select-none", () => {
    const r = validateEmployeeUpdate(testConfig, emp(), { skills: [] });
    expect(r).toMatchObject({ ok: true, updates: { skills: [] } });
  });

  it("rejects an unknown model for the engine", () => {
    const r = validateEmployeeUpdate(testConfig, emp(), { model: "ultrabad" });
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/model/i);
  });

  it("rejects an invalid effort level", () => {
    const r = validateEmployeeUpdate(testConfig, emp(), { effortLevel: "ultra" });
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/effort/i);
  });

  it("rejects an unknown engine", () => {
    const r = validateEmployeeUpdate(testConfig, emp(), { engine: "wat" });
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/engine/i);
  });

  it("validates model against the NEW engine when engine changes", () => {
    // switching to codex with a valid codex model should pass
    const ok = validateEmployeeUpdate(testConfig, emp(), {
      engine: "codex",
      model: "gpt-5.5",
    });
    expect(ok.ok).toBe(true);
    // a claude model is invalid for codex
    const bad = validateEmployeeUpdate(testConfig, emp(), {
      engine: "codex",
      model: "opus",
    });
    expect(bad.ok).toBe(false);
    expect(bad.error).toMatch(/model/i);
  });

  it("clears stale effortLevel when switching to an engine/model with no effort support", () => {
    const config = {
      ...testConfig,
      models: {
        ...(testConfig as any).models,
        antigravity: {
          models: [{ id: "gemini-flash", supportsEffort: false, effortLevels: [] }],
        },
      },
    } as unknown as JinnConfig;

    const r = validateEmployeeUpdate(config, emp({ effortLevel: "high" }), {
      engine: "antigravity",
      model: "gemini-flash",
    });

    expect(r.ok).toBe(true);
    expect(r.updates).toMatchObject({ engine: "antigravity", model: "gemini-flash", effortLevel: null });
  });

  it("rejects an empty/whitespace persona (G3)", () => {
    const empty = validateEmployeeUpdate(testConfig, emp(), { persona: "" });
    expect(empty.ok).toBe(false);
    expect(empty.error).toMatch(/persona/i);
    const blank = validateEmployeeUpdate(testConfig, emp(), { persona: "   " });
    expect(blank.ok).toBe(false);
  });

  it("rejects an empty/whitespace displayName (G3)", () => {
    const r = validateEmployeeUpdate(testConfig, emp(), { displayName: "  " });
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/displayName/i);
  });

  it("rejects wrong-typed cliFlags / alwaysNotify / reportsTo", () => {
    expect(validateEmployeeUpdate(testConfig, emp(), { cliFlags: "nope" as any }).ok).toBe(false);
    expect(validateEmployeeUpdate(testConfig, emp(), { alwaysNotify: "yes" as any }).ok).toBe(false);
    expect(validateEmployeeUpdate(testConfig, emp(), { reportsTo: 42 as any }).ok).toBe(false);
  });

  it("accepts reportsTo as a string or string array", () => {
    expect(validateEmployeeUpdate(testConfig, emp(), { reportsTo: "lead" }).ok).toBe(true);
    expect(validateEmployeeUpdate(testConfig, emp(), { reportsTo: ["a", "b"] }).ok).toBe(true);
  });

  it("rejects an empty update with no recognized fields", () => {
    const r = validateEmployeeUpdate(testConfig, emp(), {});
    expect(r.ok).toBe(false);
  });
});
