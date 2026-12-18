// packages/jinn/src/mcp/__tests__/work-item-tools-registry.test.ts
import { describe, it, expect, beforeAll } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type * as ServerModule from "../server.js";
import type * as WorkItemToolsModule from "../work-item-tools.js";
import type { JinnMcpTool } from "../toolkit.js";

process.env.JINN_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "jinn-mcp-work-items-home-"));

let buildTools: typeof ServerModule.buildTools;
let buildWorkItemTools: typeof WorkItemToolsModule.buildWorkItemTools;

function tool(name: string): JinnMcpTool {
  const t = buildWorkItemTools().find((t) => t.name === name);
  if (!t) throw new Error(`no tool ${name}`);
  return t;
}

beforeAll(async () => {
  // Loaded here, not imported statically: shared/paths freezes JINN_HOME when
  // it is first imported (paths.ts:61), so the temp home above must be set
  // before these two transitively pull it in.
  ({ buildTools } = await import("../server.js"));
  ({ buildWorkItemTools } = await import("../work-item-tools.js"));
});

describe("work-item tools — registry + schemas", () => {
  it("exposes the generic Todo verbs separately from COO approval verbs", () => {
    expect(buildWorkItemTools().map((t) => t.name)).toEqual([
      "list_work_items",
      "get_work_item",
      "get_work_item_tree",
      "search_work_items",
      "create_work_item",
      "update_work_item",
      "edit_work_item",
      "assign_work_item",
      "archive_work_item",
      "dispatch_work_item", "land_on_work_item",
      "comment_work_item",
      "list_work_item_comments",
      "attach_to_work_item",
      "list_work_item_attachments",
      "link_work_items",
      "unlink_work_items",
      "label_work_item",
      "create_label",
      "list_labels", "set_work_item_dispatch",
      "list_departments",
    ]);
    const names = buildTools().map((t) => t.name).sort();
    expect(names).toContain("create_work_item");
    expect(names).toContain("assign_work_item");
    expect(names).toContain("request_work_item_approval");
    expect(names).toContain("decide_work_item_approval");
    expect(names).toContain("escalate_work_item_approval");
    expect(names).toContain("archive_work_item");
    expect(names).toContain("fire_workflow_event");
    expect(names).toContain("cancel_workflow_run");
    expect(names.some((n) => /cancel/i.test(n) && /work_item/.test(n))).toBe(false);
    expect(names).toHaveLength(75);
  });

  it("positions list as recent/filter summaries and search as text/filter hits", () => {
    expect(tool("list_work_items").description).toMatch(/recent or filtered/i);
    expect(tool("list_work_items").description).toMatch(/compact summaries/i);
    expect(tool("search_work_items").description).toMatch(/by text/i);
    expect(tool("search_work_items").description).toMatch(/structured filters/i);
  });

  it("makes Todo hierarchy explicit on the list surface", () => {
    const properties = tool("list_work_items").inputSchema.properties;
    expect(properties.parentId).toMatchObject({ pattern: "^[A-Z]{3}-[1-9][0-9]*$" });
    expect(properties.rootId).toMatchObject({ pattern: "^[A-Z]{3}-[1-9][0-9]*$" });
    expect(tool("list_work_items").description).toMatch(/roots and sub-tasks/i);
  });

  it("create schema has no approval fields and update schema allows manual start but excludes cancelled", () => {
    const createProps = tool("create_work_item").inputSchema.properties;
    expect(Object.keys(createProps).sort()).toEqual(
      ["acceptance", "body", "department", "dueAt", "idempotencyKey", "labels", "parentId", "priority", "title", "verifyPolicy"].sort(),
    );
    expect(JSON.stringify(createProps)).not.toMatch(/approval/i);
    const status = tool("update_work_item").inputSchema.properties.status as { enum: string[] };
    expect(status.enum).toEqual(["backlog", "assigned", "executing", "in_review", "blocked", "escalated", "done"]);
    expect(status.enum).not.toContain("cancelled");
    expect(tool("update_work_item").inputSchema.properties.asOperator).toMatchObject({ type: "boolean" });
    expect(tool("get_work_item").inputSchema.properties.id).toMatchObject({
      pattern: "^[A-Z]{3}-[1-9][0-9]*$",
    });
  });

  it("ships the generic Todo doctrine in the repo template CLAUDE.md", () => {
    const template = fs.readFileSync(path.join(process.cwd(), "template", "CLAUDE.md"), "utf-8");
    const todoSkill = fs.readFileSync(
      path.join(process.cwd(), "template", "skills", "todo-handling", "SKILL.md"),
      "utf-8",
    );
    expect(template).toContain("| Todos | `skills/todo-handling/SKILL.md` |");
    expect(template).toContain("Keep the Todo ledger current.");
    expect(todoSkill).toContain("create_work_item");
    expect(todoSkill).toContain("One operator outcome should normally map to one root Todo.");
    expect(todoSkill).toContain("A checklist does not imply one Todo per item.");
    expect(todoSkill).toContain("Only independently assignable or independently reviewable deliverables become child Todos.");
    expect(todoSkill).toContain("Never mark your own produced work `done`");
    expect(template).not.toContain(["", "Users", ""].join("/"));
  });
});
