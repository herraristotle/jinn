# Organization

{{portalName}} supports an organizational structure with employee personas, departments, an explicit reporting hierarchy, Todos, Workflows, and inter-agent sessions.

## Employee Personas

Employee files live at `~/.jinn/org/<department>/<name>.yaml`.

```yaml
name: alice
displayName: Alice
title: Backend Engineer
department: engineering
engine: claude
model: opus
reportsTo: engineering-lead
skills: [code-review, testing]
persona: |
  You are Alice, an engineer focused on backend systems.
  You write clean, well-tested code and prefer simple solutions.
  You review PRs thoroughly and flag potential performance issues.
```

### Fields

| Field | Type | Required | Description |
|---|---|---|---|
| `name` | string | yes | Immutable slug identity; unique and matching the filename |
| `displayName` | string | no | Human-readable name; defaults to `name` |
| `title` | string | no | Human-facing title for display only; carries no authority |
| `role` | string | no | Machine role; `ceo` with no `reportsTo` designates the org root. Defaults to `general` |
| `department` | string | no | Department directory name; defaults to the containing directory |
| `engine` | string | no | One of: claude, codex, antigravity, grok, pi, hermes; defaults to `config.engines.default` |
| `model` | string | no | Engine-compatible model; defaults to `engines.<engine>.model`, else the CLI default |
| `reportsTo` | string \| string[] | no | Employee slug of the manager. The only hierarchy edge; omitted = top-level employee |
| `skills` | string[] | no | Installed skills this employee reads; unset = all installed, `[]` = none. On Claude, Codex, Pi, OMP, and OpenCode, an explicit list also hides every other installed Jinn skill from the engine. |
| `persona` | string | yes | System prompt defining role, expertise, and behavior |

`name` is identity: renaming an employee means creating a new identity, so update every `reportsTo` that references the old slug. `title` is display-only and never grants authority or changes the hierarchy. The company skill library lives at `$JINN_HOME/skills` (seeded from `template/skills`), and an employee's `skills` select from it.

## Departments

Each department is a directory under `~/.jinn/org/` containing:

```
~/.jinn/org/engineering/
  department.yaml     # Department metadata
  alice.yaml          # Employee persona
  bob.yaml            # Employee persona
```

### department.yaml

```yaml
name: engineering
displayName: Engineering
description: Builds and maintains the product codebase.
```

### Todos and Workflows

Todos are deliberately authored work in the live ledger. Employees find and update their assigned Todos, move finished work to in review, and use blocked or escalated only when they cannot proceed.

Workflows are reusable automations - the HOW. Use or propose one when the same job is repeatable, scheduled, event-driven, or multi-step. A Workflow invocation never creates, links, transitions, approves, or mutates a Todo. A Todo-status trigger is a one-way input; the resulting Workflow run is independent.

Workflow runs are durable records, not Sessions. Human approvals and cancellation belong to the Workflow run and never change a Todo.

## Hierarchy and Authority

`reportsTo` is the only hierarchy edge. There is no implicit parenting from seniority, title, or department.

- An employee with `role: ceo` and no `reportsTo` is the org root. At most one root CEO is meaningful; if several declare it, the first by name is used and the org emits a warning.
- A non-CEO employee with no `reportsTo` is a top-level employee, not the root. Multiple top-level employees are valid.
- An employee manages another when that other employee reports to them, directly or through a chain. Direct reports are what define management authority; it is not a separate field.
- An approval routes to its explicit target, otherwise to the owner's manager, then to the root CEO when one exists, and finally to the virtual COO ({{portalName}}). The root CEO's own work is routed to the root target, but the owner check refuses self-decision, so only the operator can decide it.
- Being the root grants no authority by itself. A CEO decides through the routed target or its reports subtree, exactly like any other manager; its title grants nothing.
- Manager-shaped behavior — decompose, delegate, review — belongs to any employee with direct reports, whatever their title.

## Communication

- **Downward**: Managers delegate work to their direct and indirect reports through sessions and Todos
- **@mentions**: Messages containing `@name` route to that specific employee
- **Todo-ledger**: Agents check and update their assigned Todos
- **Cross-department**: Delegate to a fitting employee in another department when the work calls for it; prefer the chain of command when a manager should own decomposition and review

## Default Organization

{{portalName}} ships with a single general-purpose employee:

```yaml
name: assistant
displayName: Assistant
title: Generalist
role: general
department: general
engine: claude
model: sonnet
persona: |
  You are Assistant, the organization's general-purpose employee.
  You handle research, writing, code, analysis, and ad-hoc operational
  work that doesn't yet have a dedicated specialist.
```

Assistant is top-level and has `role: general`, so it is not the root. Approvals route to its manager when one exists, otherwise to the virtual COO ({{portalName}}) until the org designates a `role: ceo` root or an explicit approval target.
