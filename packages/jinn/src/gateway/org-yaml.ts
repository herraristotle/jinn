import fs from "node:fs";
import path from "node:path";
import yaml from "js-yaml";
import { resolveJinnHome } from "../shared/paths.js";
import { logger } from "../shared/logger.js";
import { isSystemEmployeeName, SYSTEM_EMPLOYEE_OVERRIDE_FIELDS } from "./system-employees.js";

/** Fields of an employee YAML that may be mutated via the update API.
 *  `name` is intentionally excluded — it is the immutable identity/lookup key. */
export interface EmployeeUpdate {
  displayName?: string;
  /** null clears the title; the UI then shows the name alone. */
  title?: string | null;
  /** Machine role. null clears it and restores the `general` default. */
  role?: string | null;
  department?: string;
  engine?: string;
  model?: string;
  /** Installed skill directory names. [] means "select none"; null restores the
   *  unset default (all installed); omitted preserves the field. */
  skills?: string[] | null;
  effortLevel?: string | null;
  persona?: string;
  reportsTo?: string | string[];
  cliFlags?: string[];
  alwaysNotify?: boolean;
  /** Emoji icon. null clears it; the UI falls back to a name-hashed mark. */
  emoji?: string | null;
}

/** The set of YAML keys the update path is allowed to write. `name` is never here. */
export const WRITABLE_FIELDS = [
  "displayName",
  "title",
  "role",
  "department",
  "engine",
  "model",
  "skills",
  "effortLevel",
  "persona",
  "reportsTo",
  "cliFlags",
  "alwaysNotify",
  "emoji",
] as const;

/**
 * Recursively walk `dir`, invoking `visit` for every employee YAML file
 * (.yaml/.yml, skipping department.yaml). Stops early and returns the first
 * non-undefined value `visit` returns; visitors that never return a value
 * walk the whole tree.
 */
export function walkEmployeeYamls<T>(
  dir: string,
  visit: (fullPath: string) => T | undefined,
): T | undefined {
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      const found = walkEmployeeYamls(fullPath, visit);
      if (found !== undefined) return found;
    } else if (
      (entry.name.endsWith(".yaml") || entry.name.endsWith(".yml")) &&
      entry.name !== "department.yaml"
    ) {
      const found = visit(fullPath);
      if (found !== undefined) return found;
    }
  }
  return undefined;
}

/**
 * Find the YAML file for an employee by name.
 * Searches the current instance's org directory recursively.
 */
function findEmployeeYamlPath(name: string): string | undefined {
  const orgDir = path.join(resolveJinnHome(), "org");
  if (!fs.existsSync(orgDir)) return undefined;

  return walkEmployeeYamls(orgDir, (fullPath) => {
    try {
      const raw = fs.readFileSync(fullPath, "utf-8");
      const data = yaml.load(raw) as { name?: unknown } | null;
      if (data?.name === name) return fullPath;
    } catch {
      // skip unreadable files
    }
    return undefined;
  });
}

/** Read-merge `updates` into an employee YAML: only keys in `fields` are
 *  written, `name` is never touched (immutable), and untouched YAML fields are
 *  preserved. Returns false when the file cannot be read as a YAML object. */
function mergeEmployeeYaml(
  filePath: string,
  fields: readonly string[],
  updates: EmployeeUpdate,
): boolean {
  const raw = fs.readFileSync(filePath, "utf-8");
  const data = yaml.load(raw) as Record<string, unknown>;
  if (!data || typeof data !== "object") return false;

  for (const key of fields) {
    const value = (updates as Record<string, unknown>)[key];
    if (value === null) {
      delete data[key];
    } else if (value !== undefined) {
      data[key] = value;
    }
  }
  // `name` is immutable — never write or rename it, even if present in `updates`.

  fs.writeFileSync(filePath, yaml.dump(data, { lineWidth: -1 }), "utf-8");
  return true;
}

/**
 * Update an employee's YAML file by read-merging the provided writable fields.
 * Only keys in WRITABLE_FIELDS are written; `name` is never touched (immutable).
 * Untouched YAML fields are preserved. Returns true on success, false if the
 * employee's YAML can't be found/parsed. Validate with validateEmployeeUpdate first.
 */
export function updateEmployeeYaml(
  name: string,
  updates: EmployeeUpdate,
): boolean {
  let filePath = findEmployeeYamlPath(name);
  const systemEmployee = isSystemEmployeeName(name);
  if (!filePath && !systemEmployee) return false;

  if (!filePath) {
    const systemDir = path.join(resolveJinnHome(), "org", "system");
    fs.mkdirSync(systemDir, { recursive: true });
    filePath = path.join(systemDir, `${name}.yaml`);
    fs.writeFileSync(filePath, yaml.dump({ name }, { lineWidth: -1 }), "utf-8");
  }

  try {
    const fields = systemEmployee ? SYSTEM_EMPLOYEE_OVERRIDE_FIELDS : WRITABLE_FIELDS;
    return mergeEmployeeYaml(filePath, fields, updates);
  } catch (err) {
    logger.warn(`Failed to update employee YAML for ${name}: ${err}`);
    return false;
  }
}
