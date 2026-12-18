import { Field, ReadonlyValue } from "./employee-editor-fields"

type SetSelectedSkills = React.Dispatch<React.SetStateAction<string[]>>
interface SkillsListProps {
  selectedSkills: string[]
  setSelectedSkills: SetSelectedSkills
  installedSkills: Array<{ name: string; description?: string }>
  missingSkills: string[]
}

function SkillChecklist({ selectedSkills, setSelectedSkills, installedSkills, missingSkills }: SkillsListProps) {
  return (
    <div className="flex max-h-48 flex-col gap-[var(--space-1)] overflow-y-auto rounded-[var(--radius-md)] border border-[var(--separator)] p-[var(--space-2)]">
      {installedSkills.length === 0 && missingSkills.length === 0 ? (
        <span className="text-[length:var(--text-caption1)] text-[var(--text-tertiary)]">No skills installed.</span>
      ) : installedSkills.map((skill) => (
        <label key={skill.name} className="flex items-center gap-[var(--space-2)] text-[length:var(--text-subheadline)] text-[var(--text-primary)]">
          <input
            type="checkbox"
            checked={selectedSkills.includes(skill.name)}
            onChange={(e) => setSelectedSkills((prev) => e.target.checked
              ? [...prev, skill.name]
              : prev.filter((name) => name !== skill.name))}
          />
          <span>{skill.name}</span>
          {skill.description && <span className="text-[length:var(--text-caption2)] text-[var(--text-tertiary)]">{skill.description}</span>}
        </label>
      ))}
      {missingSkills.map((name) => (
        <label key={name} className="flex items-center gap-[var(--space-2)] text-[length:var(--text-subheadline)] text-[var(--system-red)]">
          <input
            type="checkbox"
            checked
            onChange={() => setSelectedSkills((prev) => prev.filter((skill) => skill !== name))}
          />
          <span>{name} (not installed)</span>
        </label>
      ))}
    </div>
  )
}

interface SkillsEditorProps {
  allSkills: boolean
  setAllSkills: (checked: boolean) => void
  selectedSkills: string[]
  setSelectedSkills: SetSelectedSkills
  installedSkills: Array<{ name: string; description?: string }>
  missingSkills: string[]
  skillsInvalid: boolean
}

function SkillsEditor({
  allSkills,
  setAllSkills,
  selectedSkills,
  setSelectedSkills,
  installedSkills,
  missingSkills,
  skillsInvalid,
}: SkillsEditorProps) {
  return (
    <div className="flex flex-col gap-[var(--space-2)]">
      <label className="flex items-center gap-[var(--space-2)] text-[length:var(--text-subheadline)] text-[var(--text-primary)]">
        <input
          type="checkbox"
          checked={allSkills}
          onChange={(e) => setAllSkills(e.target.checked)}
        />
        All installed skills
      </label>
      {!allSkills && (
        <SkillChecklist
          selectedSkills={selectedSkills}
          setSelectedSkills={setSelectedSkills}
          installedSkills={installedSkills}
          missingSkills={missingSkills}
        />
      )}
      {skillsInvalid && (
        <span className="text-[length:var(--text-caption2)] text-[var(--system-red)]">
          Remove skills that are no longer installed, or select all installed skills.
        </span>
      )}
    </div>
  )
}

// The skills section of the employee editor: an "all installed" toggle, the
// pickable list, and the not-installed entries that still need removing before
// the patch can save.
export function SkillsField({
  isSystem,
  employeeSkills,
  allSkills,
  setAllSkills,
  selectedSkills,
  setSelectedSkills,
  installedSkills,
  missingSkills,
  skillsInvalid,
}: {
  isSystem: boolean
  employeeSkills: string[] | undefined
  allSkills: boolean
  setAllSkills: (checked: boolean) => void
  selectedSkills: string[]
  setSelectedSkills: SetSelectedSkills
  installedSkills: Array<{ name: string; description?: string }>
  missingSkills: string[]
  skillsInvalid: boolean
}) {
  return (
    <Field label="Skills" hint="Unset means every installed skill; an explicit list narrows this employee's prompt.">
      {isSystem ? (
        <ReadonlyValue testId="system-readonly-skills">
          {employeeSkills === undefined ? "All installed" : employeeSkills.length === 0 ? "None" : employeeSkills.join(", ")}
        </ReadonlyValue>
      ) : (
        <SkillsEditor
          allSkills={allSkills}
          setAllSkills={setAllSkills}
          selectedSkills={selectedSkills}
          setSelectedSkills={setSelectedSkills}
          installedSkills={installedSkills}
          missingSkills={missingSkills}
          skillsInvalid={skillsInvalid}
        />
      )}
    </Field>
  )
}
