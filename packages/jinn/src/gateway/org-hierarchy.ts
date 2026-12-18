import type { Employee, OrgNode, OrgWarning, OrgHierarchy } from "../shared/types.js";

export function getPrimaryParent(
  reportsTo: string | string[] | undefined,
): string | undefined {
  if (reportsTo === undefined) return undefined;
  if (typeof reportsTo === "string") return reportsTo;
  return reportsTo.length > 0 ? reportsTo[0] : undefined;
}

export function getAllParents(
  reportsTo: string | string[] | undefined,
): string[] {
  if (reportsTo === undefined) return [];
  if (typeof reportsTo === "string") return [reportsTo];
  return [...reportsTo];
}

export function isOrgAncestor(
  hierarchy: OrgHierarchy,
  ancestor: string,
  descendant: string,
): boolean {
  let current = hierarchy.nodes[descendant]?.parentName ?? null;
  while (current) {
    if (current === ancestor) return true;
    current = hierarchy.nodes[current]?.parentName ?? null;
  }
  return false;
}

/**
 * Resolve the org graph from explicit `reportsTo` edges.
 *
 * There is no implicit parenting. `root` is the employee with `role: ceo` and
 * no `reportsTo`; without one the portal COO is the fallback approval target.
 * A non-CEO employee with no manager is a top-level employee, not the root.
 * Being root is not authority: a CEO decides through the routed target or its
 * reports subtree, exactly like any manager. Multiple CEO roots are ambiguous,
 * so the first by name wins and the rest are reported as warnings.
 */
export function resolveOrgHierarchy(
  registry: Map<string, Employee>,
): OrgHierarchy {
  const warnings: OrgWarning[] = [];
  const parentMap = new Map<string, string | null>();

  if (registry.size === 0) {
    return { root: null, nodes: {}, sorted: [], warnings: [] };
  }

  // Step 1: explicit reportsTo only.
  for (const [name, emp] of registry) {
    const primary = getPrimaryParent(emp.reportsTo);
    if (primary === undefined) continue;
    if (primary === name) {
      warnings.push({ employee: name, type: "self_ref", message: `"${name}" lists itself as reportsTo.`, ref: primary });
      continue;
    }
    if (!registry.has(primary)) {
      warnings.push({ employee: name, type: "broken_ref", message: `"${name}" reports to "${primary}" which does not exist.`, ref: primary });
      continue;
    }
    parentMap.set(name, primary);
  }

  // Step 2: Cycle detection.
  for (const [name] of registry) {
    const visited = new Set<string>();
    let current: string | null = name;
    while (current !== null) {
      if (visited.has(current)) {
        warnings.push({
          employee: name,
          type: "cycle",
          message: `Cycle detected involving "${name}". Detached from parent "${parentMap.get(name)}".`,
          ref: parentMap.get(name) ?? undefined,
        });
        parentMap.set(name, null);
        break;
      }
      visited.add(current);
      current = parentMap.get(current) ?? null;
    }
  }

  // Step 3: Cross-department check.
  for (const [name, emp] of registry) {
    const parent = parentMap.get(name);
    if (parent === null || parent === undefined) continue;
    const parentEmp = registry.get(parent);
    if (parentEmp && parentEmp.department !== emp.department) {
      const primary = getPrimaryParent(emp.reportsTo);
      if (primary === parent) {
        warnings.push({
          employee: name,
          type: "cross_department",
          message: `"${name}" (${emp.department}) reports to "${parent}" (${parentEmp.department}) across departments.`,
        });
      }
    }
  }

  // Step 4: Compute directReports, depth, chain, sorted.
  const nodes: Record<string, OrgNode> = {};
  const childrenMap = new Map<string, string[]>();

  for (const [name, emp] of registry) {
    nodes[name] = { employee: emp, parentName: parentMap.get(name) ?? null, directReports: [], depth: 0, chain: [] };
  }

  for (const [name] of registry) {
    const parent = parentMap.get(name);
    if (parent !== null && parent !== undefined && registry.has(parent)) {
      if (!childrenMap.has(parent)) childrenMap.set(parent, []);
      childrenMap.get(parent)!.push(name);
    }
  }

  for (const [, children] of childrenMap) {
    children.sort((a, b) => {
      const empA = registry.get(a)!;
      const empB = registry.get(b)!;
      const deptCmp = empA.department.localeCompare(empB.department);
      if (deptCmp !== 0) return deptCmp;
      return a.localeCompare(b);
    });
  }

  for (const [parent, children] of childrenMap) {
    if (nodes[parent]) nodes[parent].directReports = children;
  }

  const sorted: string[] = [];
  const rootNodes = Object.keys(nodes)
    .filter((name) => {
      const parent = nodes[name].parentName;
      return parent === null || !registry.has(parent);
    })
    .sort((a, b) => {
      const empA = registry.get(a)!;
      const empB = registry.get(b)!;
      const deptCmp = empA.department.localeCompare(empB.department);
      if (deptCmp !== 0) return deptCmp;
      return a.localeCompare(b);
    });
  // The root is the designated CEO, not merely a top-level employee. A CEO
  // that still declares reportsTo is a manager in someone else's tree, not
  // the root; name that instead of silently picking it.
  const ceoRoots = [...registry.values()]
    .filter((employee) => employee.system !== true && employee.role === "ceo")
    .sort((a, b) => a.name.localeCompare(b.name));
  for (const ceo of ceoRoots) {
    const manager = getPrimaryParent(ceo.reportsTo);
    if (manager !== undefined) {
      warnings.push({
        employee: ceo.name,
        type: "ceo_not_root",
        message: '"' + ceo.name + '" has role "ceo" but also reports to "' + manager + '"; a root CEO must declare no reportsTo.',
        ref: manager,
      });
    }
  }
  const rootCandidates = ceoRoots.filter((ceo) => getPrimaryParent(ceo.reportsTo) === undefined);
  const rootName: string | null = rootCandidates[0]?.name ?? null;
  if (rootCandidates.length > 1) {
    warnings.push({
      employee: rootCandidates[0].name,
      type: "multiple_ceo_roots",
      message: 'Multiple root CEOs (' + rootCandidates.map((ceo) => '"' + ceo.name + '"').join(', ') + '); "' + rootCandidates[0].name + '" is the deterministic root.',
    });
  }

  const queue: string[] = rootName
    ? [rootName, ...rootNodes.filter((name) => name !== rootName)]
    : [...rootNodes];
  while (queue.length > 0) {
    const name = queue.shift()!;
    sorted.push(name);
    const node = nodes[name];
    const parent = node.parentName;
    if (parent !== null && nodes[parent]) {
      node.depth = nodes[parent].depth + 1;
      node.chain = [...nodes[parent].chain, name];
    } else {
      node.depth = 0;
      node.chain = [name];
    }
    for (const child of node.directReports) queue.push(child);
  }

  return { root: rootName, nodes, sorted, warnings };
}
