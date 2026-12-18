import fs from "node:fs";
import path from "node:path";
import yaml from "js-yaml";
import { resolveJinnHome } from "../shared/paths.js";
import type { Employee, JinnConfig } from "../shared/types.js";
import { logger } from "../shared/logger.js";
import { getModelRegistry, effortLevelsForModel } from "../shared/models.js";
import { installedSkillNames } from "../shared/skill-commands.js";
import { walkEmployeeYamls, WRITABLE_FIELDS, type EmployeeUpdate } from "./org-yaml.js";
import {
  resolveSystemEmployees,
  SYSTEM_EMPLOYEE_OVERRIDE_FIELDS,
} from "./system-employees.js";

export { updateEmployeeYaml } from "./org-yaml.js";
export type { EmployeeUpdate } from "./org-yaml.js";

export function scanOrg(config?: JinnConfig): Map<string, Employee> {
  const registry = new Map<string, Employee>(
    resolveSystemEmployees(config).map((employee) => [employee.name, employee]),
  );
  const orgDir = path.join(resolveJinnHome(), "org");
  let installedSkills: Set<string> | undefined;

  if (!fs.existsSync(orgDir)) return registry;

  walkEmployeeYamls(orgDir, (fullPath) => {
    try {
      const raw = fs.readFileSync(fullPath, "utf-8");
      const data = yaml.load(raw) as any;
      if (data && data.name) {
        // The operator/system sentinels and the session:<uuid> namespace are
        // author identities on Todo surfaces (comments, created_by). An
        // employee slug claiming one could impersonate — or act with the
        // authority of — another principal, so those names can never be
        // registered. Skip the file (the rest of the org keeps loading).
        const name = String(data.name);
        if (/^(operator|system)$/i.test(name) || /^(session|cron|workflow):/i.test(name)) {
          logger.warn(
            `Skipping employee file ${fullPath}: the name "${name}" collides with a reserved author identity (operator, system, session:*, cron:*, or workflow:*)`,
          );
          return undefined;
        }
        const builtIn = registry.get(name);
        if (builtIn?.system) {
          const employee = { ...builtIn };
          if (typeof data.engine === "string" && data.engine.trim()) employee.engine = data.engine.trim();
          if (typeof data.model === "string" && data.model.trim()) employee.model = data.model.trim();
          if (typeof data.effortLevel === "string" && data.effortLevel.trim()) employee.effortLevel = data.effortLevel.trim();
          if (typeof data.alwaysNotify === "boolean") employee.alwaysNotify = data.alwaysNotify;
          registry.set(name, employee);
          return undefined;
        }
        if (!data.persona) return undefined;
        // Rank and orgRoot are gone, not deprecated: reporting comes from
        // reportsTo, and approval authority comes from the reports graph. A
        // file still carrying either field would otherwise load with a
        // silently different hierarchy, so name the field and what replaced it.
        if ("rank" in data) {
          logger.warn(`Employee "${name}" sets "rank", which is ignored; declare "reportsTo" to keep the reporting line.`);
        }
        if ("orgRoot" in data) {
          logger.warn(`Employee "${name}" sets "orgRoot", which is ignored; approval authority follows "reportsTo", and the portal COO is the fallback approver.`);
        }
        // An omitted engine/model is a binding default, not a hardcoded pair:
        // the config default engine wins, then that engine's pinned model.
        // Without a pinned model the engine CLI chooses its own default.
        const engine = typeof data.engine === "string" && data.engine.trim()
          ? data.engine.trim()
          : (config?.engines.default ?? "claude");
        const engineBlock = config
          ? (config.engines as unknown as Record<string, { model?: string } | undefined>)[engine]
          : undefined;
        const model = typeof data.model === "string" && data.model.trim()
          ? data.model.trim()
          : engineBlock?.model;
        const rawSkills: unknown = data.skills;
        const skillNames: string[] | undefined = Array.isArray(rawSkills)
          ? [...new Set(rawSkills.filter((s: unknown): s is string => typeof s === "string").map((s) => s.trim()).filter(Boolean))]
          : undefined;
        if (skillNames && skillNames.length > 0) {
          const installed = (installedSkills ??= installedSkillNames());
          const unknown = skillNames.filter((skill) => !installed.has(skill));
          if (unknown.length > 0) {
            logger.warn(`Employee "${name}" lists skill(s) that are not installed and will be ignored: ${unknown.join(", ")}`);
          }
        }
        const employee: Employee = {
          name: data.name,
          displayName: data.displayName || data.name,
          title: typeof data.title === "string" && data.title.trim() ? data.title.trim() : undefined,
          role: typeof data.role === "string" && data.role.trim()
            ? data.role.trim().slice(0, 64)
            : "general",
          department:
            data.department || path.basename(path.dirname(fullPath)),
          engine,
          model,
          persona: data.persona,
          emoji: typeof data.emoji === "string" ? data.emoji : undefined,
          cliFlags: Array.isArray(data.cliFlags) ? data.cliFlags : undefined,
          effortLevel: typeof data.effortLevel === "string" ? data.effortLevel : undefined,
          alwaysNotify: typeof data.alwaysNotify === "boolean" ? data.alwaysNotify : true,
          reportsTo: data.reportsTo ?? undefined,
          skills: skillNames,
          mcp: data.mcp ?? undefined,
          // GRS-017e: per-employee jinn-toolset override (force-on pilot /
          // force-off). Boolean-checked like the other optional flags — the
          // scan whitelist previously dropped it, which live QA phase D caught
          // (a YAML pilot could never arm the smoke gate).
          jinnMcp: typeof data.jinnMcp === "boolean" ? data.jinnMcp : undefined,
          provides: Array.isArray(data.provides)
            ? data.provides.filter((s: unknown) => s && typeof s === "object" && typeof (s as any).name === "string" && typeof (s as any).description === "string")
              .map((s: any) => ({ name: s.name as string, description: s.description as string }))
            : undefined,
        };
        registry.set(employee.name, employee);
      }
    } catch (err) {
      logger.warn(`Failed to parse employee file ${fullPath}: ${err}`);
    }
    return undefined; // keep walking — scanOrg visits every file
  });

  return registry;
}

export interface EmployeeUpdateResult {
  ok: boolean;
  updates?: EmployeeUpdate;
  error?: string;
}

/**
 * Validate an employee update body against the model/engine registry and the
 * Employee type's constraints. Pure — does no IO. Rejects:
 *  - `name` (immutable) and any key not in WRITABLE_FIELDS
 *  - empty/whitespace displayName or persona (an empty persona makes scanOrg drop
 *    the employee — G3)
 *  - unknown skill names, or a malformed skills list
 *  - an unknown engine, or a model/effortLevel invalid for the *resulting* engine
 *  - wrong-typed cliFlags / alwaysNotify / reportsTo
 *
 * `current` supplies the existing engine/model so model+effort can be validated
 * even when those fields aren't part of this update.
 */
export function validateEmployeeUpdate(
  config: JinnConfig,
  current: Employee,
  body: Record<string, unknown>,
): EmployeeUpdateResult {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { ok: false, error: "update body must be a JSON object" };
  }

  if ("name" in body) {
    return { ok: false, error: "field 'name' is immutable and cannot be changed" };
  }

  if (current.system) {
    const protectedFields = Object.keys(body).filter(
      (key) => !(SYSTEM_EMPLOYEE_OVERRIDE_FIELDS as readonly string[]).includes(key),
    );
    if (protectedFields.length > 0) {
      return {
        ok: false,
        error: `system employee field(s) cannot be changed: ${protectedFields.join(", ")}`,
      };
    }
  }

  const unknownKeys = Object.keys(body).filter(
    (k) => !(WRITABLE_FIELDS as readonly string[]).includes(k),
  );
  if (unknownKeys.length > 0) {
    return { ok: false, error: `unknown field(s): ${unknownKeys.join(", ")}` };
  }

  const updates: EmployeeUpdate = {};

  // --- non-empty string fields ---
  for (const key of ["displayName", "department", "persona"] as const) {
    if (body[key] !== undefined) {
      const v = body[key];
      if (typeof v !== "string" || !v.trim()) {
        return { ok: false, error: `${key} must be a non-empty string` };
      }
      updates[key] = v;
    }
  }
  if (body.title !== undefined) {
    if (body.title === null) {
      updates.title = null;
    } else if (typeof body.title !== "string" || !body.title.trim()) {
      return { ok: false, error: "title must be a non-empty string or null" };
    } else {
      updates.title = body.title;
    }
  }

  // --- role (free text; `ceo` names the org root when it has no manager) ---
  if (body.role !== undefined) {
    if (body.role === null) {
      updates.role = null;
    } else if (typeof body.role !== "string" || !body.role.trim() || body.role.trim().length > 64) {
      return { ok: false, error: "role must be a non-empty string of at most 64 characters, or null" };
    } else {
      updates.role = body.role.trim();
    }
  }

  // --- skills (installed directory names under $JINN_HOME/skills) ---
  if (body.skills !== undefined) {
    if (body.skills === null) {
      updates.skills = null;
    } else {
      const v = body.skills;
      if (
        !Array.isArray(v) ||
        v.length > 64 ||
        v.some((entry) => typeof entry !== "string" || !entry.trim() || entry.length > 128)
      ) {
        return { ok: false, error: "skills must be an array of at most 64 installed skill names" };
      }
      const skills = [...new Set((v as string[]).map((entry) => entry.trim()))];
      const unknown = skills.filter((name) => !installedSkillNames().has(name));
      if (unknown.length > 0) {
        return { ok: false, error: `unknown skill(s): ${unknown.join(", ")} (installed skills are directories under $JINN_HOME/skills)` };
      }
      updates.skills = skills;
    }
  }

  // --- engine (must exist in the registry) ---
  const registry = getModelRegistry(config);
  if (body.engine !== undefined) {
    if (typeof body.engine !== "string" || !body.engine.trim()) {
      return { ok: false, error: "engine must be a non-empty string" };
    }
    const engineId = body.engine.trim();
    if (!registry[engineId]) {
      const known = Object.keys(registry).join(", ");
      return { ok: false, error: `unknown engine "${engineId}" (known: ${known || "none"})` };
    }
    updates.engine = engineId;
  }

  const resultingEngine = updates.engine ?? current.engine;

  // --- model (valid for the resulting engine) ---
  if (body.model !== undefined) {
    if (typeof body.model !== "string" || !body.model.trim()) {
      return { ok: false, error: "model must be a non-empty string" };
    }
    const modelId = body.model.trim();
    const entry = registry[resultingEngine];
    if (entry && !entry.models.some((m) => m.id === modelId)) {
      if (resultingEngine === "pi") {
        // Pi models are discovered dynamically; tolerate an id the snapshot hasn't caught yet.
        logger.warn(`pi model "${modelId}" not in discovered set yet — allowing`);
      } else {
        const known = entry.models.map((m) => m.id).join(", ");
        return { ok: false, error: `unknown model "${modelId}" for engine "${resultingEngine}" (known: ${known || "none"})` };
      }
    }
    updates.model = modelId;
  }

  // --- effortLevel (valid for the resulting engine+model) ---
  const effectiveModel = updates.model ?? current.model ?? undefined;
  if (body.effortLevel !== undefined) {
    if (typeof body.effortLevel !== "string" || !body.effortLevel.trim()) {
      return { ok: false, error: "effortLevel must be a non-empty string" };
    }
    const level = body.effortLevel.trim();
    const valid = effortLevelsForModel(config, resultingEngine, effectiveModel);
    if (valid.length === 0) {
      return { ok: false, error: `engine "${resultingEngine}"${effectiveModel ? ` model "${effectiveModel}"` : ""} does not support effort levels` };
    }
    if (!valid.includes(level)) {
      return { ok: false, error: `invalid effortLevel "${level}" (valid: ${valid.join(", ")})` };
    }
    updates.effortLevel = level;
  } else if (current.effortLevel) {
    const level = current.effortLevel.trim();
    const valid = effortLevelsForModel(config, resultingEngine, effectiveModel);
    if (level && (valid.length === 0 || !valid.includes(level))) {
      updates.effortLevel = null;
    }
  }

  // --- reportsTo (string | string[]) ---
  if (body.reportsTo !== undefined) {
    const v = body.reportsTo;
    const isString = typeof v === "string" && v.trim().length > 0;
    const isStringArray = Array.isArray(v) && v.every((x) => typeof x === "string" && x.trim().length > 0);
    if (!isString && !isStringArray) {
      return { ok: false, error: "reportsTo must be a non-empty string or array of strings" };
    }
    updates.reportsTo = v as string | string[];
  }

  // --- cliFlags (string[]) ---
  if (body.cliFlags !== undefined) {
    const v = body.cliFlags;
    if (!Array.isArray(v) || !v.every((x) => typeof x === "string")) {
      return { ok: false, error: "cliFlags must be an array of strings" };
    }
    updates.cliFlags = v as string[];
  }

  // --- alwaysNotify (boolean) ---
  if (body.alwaysNotify !== undefined) {
    if (typeof body.alwaysNotify !== "boolean") {
      return { ok: false, error: "alwaysNotify must be a boolean" };
    }
    updates.alwaysNotify = body.alwaysNotify;
  }

  // --- emoji (one grapheme pair at most; null clears) ---
  if (body.emoji !== undefined) {
    if (body.emoji === null) {
      updates.emoji = null;
    } else if (typeof body.emoji !== "string") {
      return { ok: false, error: "emoji must be a string or null" };
    } else {
      const value = body.emoji.trim();
      if (!value || [...value].length > 8) {
        return { ok: false, error: "emoji must be 1-8 characters" };
      }
      updates.emoji = value;
    }
  }

  if (Object.keys(updates).length === 0) {
    return { ok: false, error: "no recognized fields to update" };
  }

  return { ok: true, updates };
}

export function extractMention(
  text: string,
  registry: Map<string, Employee>,
): Employee | undefined {
  for (const [name, employee] of registry) {
    if (text.includes(`@${name}`)) {
      return employee;
    }
  }
  return undefined;
}
