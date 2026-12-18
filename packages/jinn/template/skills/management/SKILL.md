---
name: management
description: Manage departments, employees, hierarchy, delegation, and Todo ownership
---

# Management Skill

Use this skill to hire, fire, retitle, move, or inspect employees and departments. Use `list_employees`, `find_employees`, and `get_employee` before changing the org so decisions reflect the resolved hierarchy and active roster.

Employee persona files live under `$JINN_HOME/org/<department>/<name>.yaml`; `$JINN_HOME` defaults to `~/.jinn`. Department metadata lives beside them in `department.yaml`. There is no org-write MCP surface, so make narrow filesystem edits and validate YAML before finishing.

## Persona contract

Employee fields:

- `name`: immutable kebab-case identity matching the filename.
- `displayName`: optional human-readable name; defaults to `name`.
- `title`: optional human-facing title for display only. It grants no authority.
- `role`: optional machine role; `ceo` with no `reportsTo` designates the org root. Defaults to `general`.
- `department`: optional parent directory name; defaults to the containing directory.
- `engine`: one of claude, codex, antigravity, grok, pi, hermes; defaults to `config.engines.default`.
- `model`: optional engine-compatible model; defaults to `engines.<engine>.model`, else the engine CLI's default.
- `reportsTo`: optional employee slug for the manager. This is the only hierarchy edge.
- `skills`: optional list of installed skill names; unset = all installed, `[]` = none.
- `persona`: required focused role, expertise, boundaries, and reporting behavior.

An employee with `role: ceo` and no `reportsTo` is the root; a non-CEO with no `reportsTo` is top-level. Multiple top-level employees are valid, but only one root CEO is meaningful. Nobody gains authority from `title`, from a former position, or from being the root: an employee manages another only when that employee reports to them, directly or through a chain, and direct reports are what make someone a manager. An approval routes to its explicit target, otherwise to the owner's manager, then to the root CEO when one exists, and finally to the virtual COO. The CEO's own work is routed to the root target, but the owner check refuses self-decision, so only the operator can decide it. The operator can decide an escalated, COO-routed, or root-routed approval.

```yaml
name: api-builder
displayName: API Builder
title: Backend Engineer
department: engineering
engine: claude
model: sonnet
reportsTo: engineering-lead
skills: [testing]
persona: |
  You build and test backend services. Escalate architecture decisions
  to your manager and report outcomes with command evidence.
```

## Operations

### Hire or create a department

Confirm the role and title, department, engine, model, skills, persona, and manager (`reportsTo`). Create missing departments only with the user's agreement. Write the persona, verify that `get_employee` resolves it without warnings, and report the chosen manager and whether the employee is a root.

### Fire

Inspect the employee with `get_employee`, including direct reports and parent. Surface active Todos before removal. Reassign direct reports to the departing employee's manager, or remove their `reportsTo` when the departing employee is a root. Reassign or block active work as directed, then remove the persona and verify the roster.

### Change title, manager, or department

Edit `title` for display-only role changes. Edit `reportsTo` to change the reporting structure; to make an employee a manager, point other employees' `reportsTo` at them instead of inventing a privilege. Reconsider `reportsTo` whenever department membership changes. When moving an employee, decide separately whether their direct reports move or stay; update active Todo ownership if needed. Verify that the resulting hierarchy has no cycles or broken references.

Manager personas need only compact operating direction: own decomposition and review, use `delegate_task` for tracked work or `spawn_session` for quick consultation, end the turn while children work, use `read_session` only after a callback or as a missed-callback fallback, and synthesize results for the layer above. The `delegation` skill owns the full protocol.

### Delegate and review

Use `delegate_task` when assignment should start immediately. Otherwise use `create_work_item` then `assign_work_item`: creation never carries an assignee, so authoring and assignment are always separate calls. Keep repeatable or scheduled procedure in a Workflow, not a long delegation prompt. Review status through `list_work_items` or `search_work_items`; producers submit finished work for review and reviewers close it. The `todo-handling` skill owns status and approval rules.

## Guardrails

- Warn before deleting an employee, orphaning reports, or stranding active work.
- Reject duplicate employee ids, self-reports, and invalid or cyclic report targets.
- Surface hierarchy warnings — broken references, cycles, multiple org roots — instead of hiding them.
- Preserve persona-specific expertise when adding manager responsibilities.
- Keep `title` display-only; never treat it as authority.
- Confirm the resulting employee, department, manager, approval root, and Todo ownership.
