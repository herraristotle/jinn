import path from "node:path";
import { describe, expect, it } from "vitest";
import { SKILLS_DIR } from "../paths.js";
import {
  claudeSkillOverrides,
  engineSkillArgs,
  hiddenSkillNames,
  resolveEngineSkillMount,
} from "../skill-commands.js";

const INSTALLED = new Set(["alpha", "beta", "gamma"]);

describe("resolveEngineSkillMount", () => {
  it("leaves native discovery alone when the employee does not narrow its skills", () => {
    expect(resolveEngineSkillMount(undefined, INSTALLED)).toBeUndefined();
  });

  it("turns an empty list into an explicit mount of nothing", () => {
    expect(resolveEngineSkillMount([], INSTALLED)).toEqual({
      installed: ["alpha", "beta", "gamma"],
      selected: [],
    });
  });

  it("keeps only installed, deduplicated selections and carries the full inventory", () => {
    expect(resolveEngineSkillMount(["gamma", "missing", "gamma"], INSTALLED)).toEqual({
      installed: ["alpha", "beta", "gamma"],
      selected: ["gamma"],
    });
  });
});

describe("engineSkillArgs", () => {
  it("emits nothing when native discovery is allowed", () => {
    expect(engineSkillArgs(undefined)).toEqual([]);
  });

  it("disables discovery and mounts an empty selection", () => {
    expect(engineSkillArgs({ installed: ["alpha"], selected: [] })).toEqual(["--no-skills"]);
  });

  it("loads each selected skill explicitly", () => {
    expect(engineSkillArgs({ installed: ["alpha", "beta"], selected: ["alpha", "beta"] })).toEqual([
      "--no-skills",
      "--skill",
      path.join(SKILLS_DIR, "alpha"),
      "--skill",
      path.join(SKILLS_DIR, "beta"),
    ]);
  });
});

describe("native skill hiding", () => {
  it("maps every unselected installed skill to Claude's off state", () => {
    expect(claudeSkillOverrides({ installed: ["alpha", "beta", "gamma"], selected: ["beta"] })).toEqual({
      alpha: "off",
      gamma: "off",
    });
    expect(claudeSkillOverrides({ installed: ["alpha"], selected: ["alpha"] })).toBeUndefined();
    expect(claudeSkillOverrides(undefined)).toBeUndefined();
  });

  it("returns the unselected names OpenCode must deny", () => {
    expect(hiddenSkillNames({ installed: ["alpha", "beta"], selected: ["alpha"] })).toEqual(["beta"]);
    expect(hiddenSkillNames({ installed: ["alpha"], selected: [] })).toEqual(["alpha"]);
    expect(hiddenSkillNames(undefined)).toEqual([]);
  });
});
