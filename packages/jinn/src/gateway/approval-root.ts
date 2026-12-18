import { loadConfig } from "../shared/config.js";
import { logger } from "../shared/logger.js";
import type { Employee } from "../shared/types.js";
import { getPrimaryParent } from "./org-hierarchy.js";
import { orgRegistry } from "./org-registry.js";

export type ApprovalRootKind = "virtual" | "employee";

export interface RootApprovalTarget {
  name: string;
  department: string | null;
  kind: ApprovalRootKind;
}

const warnedPortalRootCollisions = new Set<string>();

function configuredPortalName(): string {
  try {
    const portalName = loadConfig().portal?.portalName?.trim();
    if (portalName) return portalName;
  } catch {
    // Tests and partially-seeded homes may not have a complete config yet.
  }
  return "Jinn";
}

/** A designated CEO (`role: ceo`, no manager) is the real org root. It is a
 *  manager for authority purposes: its subtree decisions use the ordinary
 *  direct-report rules, and the reports-graph target routes approvals to it.
 *  This is not new authority; it replaces the virtual COO only when the org
 *  explicitly names a root. */
export function ceoApprovalRoot(registry: Map<string, Employee>): RootApprovalTarget | null {
  const ceo = [...registry.values()]
    .filter(
      (employee) =>
        employee.system !== true &&
        employee.role === "ceo" &&
        getPrimaryParent(employee.reportsTo) === undefined,
    )
    .sort((a, b) => a.name.localeCompare(b.name))[0];
  return ceo ? { name: ceo.name, department: ceo.department, kind: "employee" } : null;
}

export function portalApprovalRoot(registry: Map<string, Employee>): RootApprovalTarget | null {
  const configuredName = configuredPortalName();
  if (!registry.has(configuredName)) return { name: configuredName, department: null, kind: "virtual" };

  if (!warnedPortalRootCollisions.has(configuredName)) {
    warnedPortalRootCollisions.add(configuredName);
    logger.warn(`portal.portalName "${configuredName}" collides with an org employee; ignoring it as approval root so employee authority cannot inherit virtual COO authority`);
  }

  for (const candidate of ["Jinn", "Portal COO", "operator", "COO"]) {
    if (candidate !== configuredName && !registry.has(candidate)) {
      return { name: candidate, department: null, kind: "virtual" };
    }
  }

  logger.warn("No collision-free virtual approval root name is available; COO-default approval routing is disabled until portal.portalName is distinct from org employees");
  return null;
}

export function resolveRootApprovalTarget(): RootApprovalTarget | null {
  const registry = orgRegistry();
  return ceoApprovalRoot(registry) ?? portalApprovalRoot(registry);
}
