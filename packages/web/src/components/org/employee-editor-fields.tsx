import type { Employee } from "@/lib/api"

export const NONE = "__none__"

export function firstReportsTo(rt: Employee["reportsTo"]): string {
  if (!rt) return ""
  return Array.isArray(rt) ? (rt[0] ?? "") : rt
}

interface FieldProps {
  label: string
  children: React.ReactNode
  hint?: string
}
export function Field({ label, children, hint }: FieldProps) {
  return (
    <div className="flex flex-col gap-[var(--space-1)]">
      <label className="text-[length:var(--text-caption2)] font-[var(--weight-semibold)] uppercase tracking-[var(--tracking-wide)] text-[var(--text-tertiary)]">
        {label}
      </label>
      {children}
      {hint && <span className="text-[length:var(--text-caption2)] text-[var(--text-quaternary)]">{hint}</span>}
    </div>
  )
}

export function ReadonlyValue({ children, testId, tall }: {
  children: React.ReactNode
  testId?: string
  tall?: boolean
}) {
  return (
    <div
      data-testid={testId}
      aria-readonly="true"
      className={`w-full rounded-[var(--radius-md)] bg-[var(--fill-quaternary)] px-[var(--space-3)] py-[var(--space-2)] text-[length:var(--text-subheadline)] text-[var(--text-secondary)] ${
        tall ? "max-h-60 min-h-40 overflow-y-auto whitespace-pre-wrap leading-relaxed" : "min-h-9"
      }`}
    >
      {children}
    </div>
  )
}

export function sameSkills(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false
  const set = new Set(a)
  return b.every((name) => set.has(name))
}

export const inputCls =
  "w-full rounded-[var(--radius-md)] bg-[var(--fill-quaternary)] border border-[var(--separator)] px-[var(--space-3)] py-[var(--space-2)] text-[length:var(--text-subheadline)] text-[var(--text-primary)] outline-none focus:border-[var(--accent)] focus:ring-1 focus:ring-[var(--accent)]"
