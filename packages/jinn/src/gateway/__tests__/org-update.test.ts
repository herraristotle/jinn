import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import yaml from "js-yaml";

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

import { updateEmployeeYaml } from "../org.js";

function writeYaml(subdir: string, filename: string, content: string) {
  const dir = path.join(tmpDir, subdir);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, filename), content, "utf-8");
}

function readYaml(subdir: string, filename: string): any {
  return yaml.load(fs.readFileSync(path.join(tmpDir, subdir, filename), "utf-8"));
}

describe("updateEmployeeYaml", () => {
  beforeEach(() => {
    tmpDir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "org-update-test-")), "org");
    fs.mkdirSync(tmpDir, { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(path.dirname(tmpDir), { recursive: true, force: true });
  });

  it("updates alwaysNotify field in existing YAML", () => {
    writeYaml("platform", "dev.yaml", `
name: dev
persona: A developer
`);
    const result = updateEmployeeYaml("dev", { alwaysNotify: false });
    expect(result).toBe(true);

    const data = readYaml("platform", "dev.yaml");
    expect(data.alwaysNotify).toBe(false);
    expect(data.name).toBe("dev");
    expect(data.persona).toBe("A developer");
  });

  it("sets alwaysNotify to true", () => {
    writeYaml("platform", "worker.yaml", `
name: worker
persona: A worker
alwaysNotify: false
`);
    const result = updateEmployeeYaml("worker", { alwaysNotify: true });
    expect(result).toBe(true);

    const data = readYaml("platform", "worker.yaml");
    expect(data.alwaysNotify).toBe(true);
  });

  it("removes fields set to null", () => {
    writeYaml("platform", "dev.yaml", `
name: dev
persona: A developer
engine: claude
effortLevel: high
`);
    const result = updateEmployeeYaml("dev", { effortLevel: null });
    expect(result).toBe(true);

    const data = readYaml("platform", "dev.yaml");
    expect(data.effortLevel).toBeUndefined();
  });

  it("returns false for non-existent employee", () => {
    const result = updateEmployeeYaml("ghost", { alwaysNotify: false });
    expect(result).toBe(false);
  });

  it("preserves all other YAML fields when updating one field", () => {
    writeYaml("content", "lead.yaml", `
name: content-lead
displayName: Content Lead
title: Content Lead
department: content
engine: claude
model: opus
persona: The content lead
emoji: "🏠"
`);
    updateEmployeeYaml("content-lead", { alwaysNotify: false });

    const data = readYaml("content", "lead.yaml");
    expect(data.displayName).toBe("Content Lead");
    expect(data.department).toBe("content");
    expect(data.title).toBe("Content Lead");
    expect(data.engine).toBe("claude");
    expect(data.model).toBe("opus");
    expect(data.emoji).toBe("🏠");
    expect(data.alwaysNotify).toBe(false);
  });

  it("writes the wider field set (displayName, title, role, department, skills, engine, model, effortLevel, persona, reportsTo, cliFlags)", () => {
    writeYaml("platform", "wide.yaml", `
name: wide
persona: Original persona
`);
    const result = updateEmployeeYaml("wide", {
      displayName: "Wide Load",
      title: "Wide Role",
      role: "ceo",
      department: "ventures",
      skills: ["management"],
      engine: "codex",
      model: "gpt-5.3-codex",
      effortLevel: "high",
      persona: "New persona",
      reportsTo: "boss",
      cliFlags: ["--chrome"],
      alwaysNotify: false,
    });
    expect(result).toBe(true);

    const data = readYaml("platform", "wide.yaml");
    expect(data.name).toBe("wide"); // immutable
    expect(data.displayName).toBe("Wide Load");
    expect(data.title).toBe("Wide Role");
    expect(data.role).toBe("ceo");
    expect(data.department).toBe("ventures");
    expect(data.skills).toEqual(["management"]);
    expect(data.engine).toBe("codex");
    expect(data.model).toBe("gpt-5.3-codex");
    expect(data.effortLevel).toBe("high");
    expect(data.persona).toBe("New persona");
    expect(data.reportsTo).toBe("boss");
    expect(data.cliFlags).toEqual(["--chrome"]);
    expect(data.alwaysNotify).toBe(false);
  });

  it("clears an explicit skills selection with null, restoring the all-installed default", () => {
    writeYaml("platform", "skillful.yaml", `
name: skillful
skills:
  - management
persona: Original persona
`);
    const result = updateEmployeeYaml("skillful", { skills: null });

    expect(result).toBe(true);
    expect(readYaml("platform", "skillful.yaml").skills).toBeUndefined();
  });

  it("never writes/renames the immutable name field", () => {
    writeYaml("platform", "safe.yaml", `
name: safe
persona: Original persona
`);
    // Even if a `name` sneaks into the updates object, it must be ignored.
    updateEmployeeYaml("safe", { name: "renamed", persona: "Changed" } as any);

    const data = readYaml("platform", "safe.yaml");
    expect(data.name).toBe("safe");
    expect(data.persona).toBe("Changed");
  });

  it("merges only provided keys, preserving untouched fields", () => {
    writeYaml("platform", "merge.yaml", `
name: merge
displayName: Merge Me
title: Merge Me
department: platform
engine: claude
model: opus
persona: Keep me
emoji: "🧩"
`);
    updateEmployeeYaml("merge", {});

    const data = readYaml("platform", "merge.yaml");
    expect(data.title).toBe("Merge Me");
    expect(data.displayName).toBe("Merge Me");
    expect(data.persona).toBe("Keep me");
    expect(data.emoji).toBe("🧩");
    expect(data.engine).toBe("claude");
    expect(data.model).toBe("opus");
  });
});
