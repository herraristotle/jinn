import { useEffect, useMemo, useState } from "react"
import { api } from "@/lib/api"
import type { Employee, EmployeeUpdate } from "@/lib/api"
import { Button } from "@/components/ui/button"
import { Textarea } from "@/components/ui/textarea"
import { Switch } from "@/components/ui/switch"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { ModelSelectorRow, type SelectorValue } from "@/components/chat/model-selector-row"

import {
  NONE,
  firstReportsTo,
  Field,
  ReadonlyValue,
  sameSkills,
  inputCls,
} from "./employee-editor-fields"
import { SkillsField } from "./skills-field"

export function EmployeeEditor({
  employee,
  onCancel,
  onSaved,
}: {
  employee: Employee
  onCancel: () => void
  onSaved: (emp: Employee) => void
}) {
  const [displayName, setDisplayName] = useState(employee.displayName || employee.name)
  const [title, setTitle] = useState(employee.title ?? "")
  const [role, setRole] = useState(employee.role ?? "general")
  const [department, setDepartment] = useState(employee.department || "")
  const [reportsTo, setReportsTo] = useState(firstReportsTo(employee.reportsTo))
  const [allSkills, setAllSkills] = useState(employee.skills === undefined)
  const [selectedSkills, setSelectedSkills] = useState<string[]>(employee.skills ?? [])
  const [installedSkills, setInstalledSkills] = useState<Array<{ name: string; description?: string }>>([])
  const [persona, setPersona] = useState(employee.persona || "")
  const [alwaysNotify, setAlwaysNotify] = useState(employee.alwaysNotify ?? true)
  const [cliFlags, setCliFlags] = useState((employee.cliFlags ?? []).join(" "))
  const [selector, setSelector] = useState<SelectorValue>({
    engine: employee.engine,
    model: employee.model,
    effortLevel: employee.effortLevel,
  })
  const isSystem = employee.system === true

  // Department + reportsTo option lists come from the live org.
  const [departments, setDepartments] = useState<string[]>([])
  const [employeeNames, setEmployeeNames] = useState<string[]>([])
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    api.getOrg().then((o) => {
      setDepartments(o.departments)
      setEmployeeNames(o.employees.map((e) => e.name).filter((n) => n !== employee.name))
    }).catch(() => {})
  }, [employee.name])

  useEffect(() => {
    let cancelled = false
    api.getSkills().then((rows) => {
      if (!cancelled) setInstalledSkills(rows)
    }).catch(() => {})
    return () => { cancelled = true }
  }, [])

  const missingSkills = selectedSkills.filter((name) => !installedSkills.some((skill) => skill.name === name))
  const skillsChanged = allSkills
    ? employee.skills !== undefined
    : employee.skills === undefined || !sameSkills(employee.skills, selectedSkills)
  const skillsInvalid = skillsChanged && !allSkills && missingSkills.length > 0
  const personaInvalid = persona.trim().length === 0
  const displayNameInvalid = displayName.trim().length === 0
  const canSave = !saving && !personaInvalid && !displayNameInvalid && !skillsInvalid

  // Build a patch of only the changed fields.
  const patch = useMemo<EmployeeUpdate>(() => {
    const p: EmployeeUpdate = {}
    if (displayName !== (employee.displayName || employee.name)) p.displayName = displayName.trim()
    const trimmedTitle = title.trim()
    if (trimmedTitle !== (employee.title ?? "")) p.title = trimmedTitle || null
    const trimmedRole = role.trim() || "general"
    if (trimmedRole !== (employee.role ?? "general")) p.role = trimmedRole
    if (department !== (employee.department || "")) p.department = department
    if (skillsChanged) p.skills = allSkills ? null : selectedSkills
    const origReports = firstReportsTo(employee.reportsTo)
    if (reportsTo !== origReports) p.reportsTo = reportsTo || undefined
    if (persona !== employee.persona) p.persona = persona
    if (alwaysNotify !== (employee.alwaysNotify ?? true)) p.alwaysNotify = alwaysNotify
    const flags = cliFlags.split(/\s+/).filter(Boolean)
    if (flags.join(" ") !== (employee.cliFlags ?? []).join(" ")) p.cliFlags = flags
    if (selector.engine !== employee.engine) p.engine = selector.engine
    if (selector.model !== employee.model) p.model = selector.model
    if (selector.effortLevel !== employee.effortLevel) p.effortLevel = selector.effortLevel
    return p
  }, [displayName, title, role, department, skillsChanged, allSkills, selectedSkills, reportsTo, persona, alwaysNotify, cliFlags, selector, employee])

  const dirty = Object.keys(patch).length > 0

  async function save() {
    if (!canSave) return
    setSaving(true)
    setError(null)
    try {
      const res = await api.updateEmployee(employee.name, patch)
      if (res.employee) onSaved(res.employee)
      else onSaved({ ...employee, ...patch } as Employee)
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to save")
      setSaving(false)
    }
  }

  function onKeyDown(e: React.KeyboardEvent) {
    if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
      e.preventDefault()
      void save()
    }
  }

  return (
    <div
      className="rounded-[var(--radius-lg,16px)] border border-[var(--separator)] bg-[var(--material-regular)] p-[var(--space-5)] flex flex-col gap-[var(--space-4)]"
      onKeyDown={onKeyDown}
    >
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-2">
          <h2 className="text-[length:var(--text-headline)] font-[var(--weight-bold)] text-[var(--text-primary)] m-0">
            Edit employee
          </h2>
          {isSystem && (
            <span className="rounded-full bg-[var(--fill-tertiary)] px-2 py-0.5 text-[length:var(--text-caption2)] font-[var(--weight-semibold)] text-[var(--text-secondary)]">
              System
            </span>
          )}
        </div>
        <span className="text-[length:var(--text-caption2)] font-[family-name:var(--font-mono)] text-[var(--text-tertiary)]">
          {employee.name}
        </span>
      </div>

      <Field label="Display name">
        {isSystem ? (
          <ReadonlyValue>{displayName}</ReadonlyValue>
        ) : (
          <input
            className={inputCls}
            value={displayName}
            onChange={(e) => setDisplayName(e.target.value)}
            aria-invalid={displayNameInvalid}
          />
        )}
        {displayNameInvalid && (
          <span className="text-[length:var(--text-caption2)] text-[var(--system-red)]">Required.</span>
        )}
      </Field>

      <div className="grid grid-cols-2 gap-[var(--space-3)]">
        <Field label="Title">
          {isSystem ? (
            <ReadonlyValue testId="system-readonly-title">{title || "None"}</ReadonlyValue>
          ) : (
            <input
              className={inputCls}
              value={title}
              placeholder="None"
              onChange={(e) => setTitle(e.target.value)}
            />
          )}
        </Field>

        <Field label="Role" hint="Set to ceo with no manager to make this employee the org root and default approval target.">
          {isSystem ? (
            <ReadonlyValue testId="system-readonly-role">{role || "general"}</ReadonlyValue>
          ) : (
            <input
              className={inputCls}
              value={role}
              placeholder="general"
              onChange={(e) => setRole(e.target.value)}
            />
          )}
        </Field>

        <Field label="Department">
          {isSystem ? (
            <ReadonlyValue testId="system-readonly-department">{department || "None"}</ReadonlyValue>
          ) : <Select value={department || NONE} onValueChange={(v) => setDepartment(v === NONE ? "" : v)}>
            <SelectTrigger>
              <SelectValue placeholder="None" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={NONE}>None</SelectItem>
              {departments.map((d) => (
                <SelectItem key={d} value={d}>{d}</SelectItem>
              ))}
              {department && !departments.includes(department) && (
                <SelectItem value={department}>{department}</SelectItem>
              )}
            </SelectContent>
          </Select>}
        </Field>
      </div>

      <Field label="Reports to" hint="Changing this re-parents the node on the map.">
        {isSystem ? (
          <ReadonlyValue>{reportsTo || "None (top level)"}</ReadonlyValue>
        ) : <Select value={reportsTo || NONE} onValueChange={(v) => setReportsTo(v === NONE ? "" : v)}>
          <SelectTrigger>
            <SelectValue placeholder="None" />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={NONE}>None (top level)</SelectItem>
            {employeeNames.map((n) => (
              <SelectItem key={n} value={n}>{n}</SelectItem>
            ))}
          </SelectContent>
        </Select>}
      </Field>

      <SkillsField
        isSystem={isSystem}
        employeeSkills={employee.skills}
        allSkills={allSkills}
        setAllSkills={setAllSkills}
        selectedSkills={selectedSkills}
        setSelectedSkills={setSelectedSkills}
        installedSkills={installedSkills}
        missingSkills={missingSkills}
        skillsInvalid={skillsInvalid}
      />

      <Field label="Engine · Model · Effort" hint="Applies to new sessions for this employee.">
        <div className="rounded-[var(--radius-md)] bg-[var(--fill-quaternary)] border border-[var(--separator)] px-[var(--space-3)] py-[var(--space-2)]">
          <ModelSelectorRow mode="new" value={selector} onChange={setSelector} />
        </div>
      </Field>

      <Field label="Persona / instructions">
        {isSystem ? (
          <ReadonlyValue testId="system-readonly-persona" tall>{persona}</ReadonlyValue>
        ) : (
          <>
            <Textarea
              rows={10}
              value={persona}
              onChange={(e) => setPersona(e.target.value)}
              aria-invalid={personaInvalid}
            />
            <div className="flex justify-between">
              {personaInvalid ? (
                <span className="text-[length:var(--text-caption2)] text-[var(--system-red)]">Persona cannot be empty.</span>
              ) : <span />}
              <span className="text-[length:var(--text-caption2)] text-[var(--text-quaternary)]">{persona.length} chars</span>
            </div>
          </>
        )}
      </Field>

      <Field label="CLI flags" hint="Space-separated, e.g. --chrome">
        {isSystem ? (
          <ReadonlyValue>{cliFlags || "None"}</ReadonlyValue>
        ) : (
          <input className={inputCls} value={cliFlags} onChange={(e) => setCliFlags(e.target.value)} />
        )}
      </Field>

      <div className="flex items-center justify-between">
        <label className="text-[length:var(--text-subheadline)] text-[var(--text-secondary)]">Always notify</label>
        <Switch checked={alwaysNotify} onCheckedChange={setAlwaysNotify} />
      </div>

      {error && (
        <div
          className="rounded-[var(--radius-md)] px-[var(--space-3)] py-[var(--space-2)] text-[length:var(--text-caption1)] text-[var(--system-red)]"
          style={{ background: "color-mix(in srgb, var(--system-red) 10%, transparent)", border: "1px solid color-mix(in srgb, var(--system-red) 30%, transparent)" }}
        >
          {error}
        </div>
      )}

      <div className="sticky bottom-[calc(49px+var(--safe-bottom))] flex items-center justify-end gap-[var(--space-2)] bg-[var(--material-regular)] pt-[var(--space-2)] lg:bottom-0">
        <Button variant="ghost" onClick={onCancel} disabled={saving}>Cancel</Button>
        <Button onClick={() => void save()} disabled={!canSave || !dirty}>
          {saving ? "Saving…" : "Save"}
        </Button>
      </div>
    </div>
  )
}
