import { useEffect, useMemo, useState } from 'react'
import type { OrgData } from '@/lib/api'

// Employee picker state for new chat. Seeded from initialEmployee so a
// "contact this employee" click / ?employee= deep-link opens the new chat
// with that employee preselected (the pane is remounted via key on change).
export function useChatEmployeePicker({ sessionId, initialEmployee, orgData }: {
  sessionId: string | null
  initialEmployee?: string | null
  orgData: OrgData | undefined
}) {
  const [selectedEmployee, setSelectedEmployee] = useState<string | null>(initialEmployee ?? null)

  const pickerEmployees = Array.isArray(orgData?.employees)
    ? orgData.employees.map((emp) => ({
        name: emp.name,
        displayName: emp.displayName,
        department: emp.department,
        title: emp.title,
        engine: emp.engine,
        model: emp.model,
        effortLevel: emp.effortLevel,
      }))
    : []
  const employeeDisplayNames = useMemo(
    () => Object.fromEntries((orgData?.employees ?? []).map((employee) => [employee.name, employee.displayName])),
    [orgData],
  )
  // Reset the employee picker when there is no session (the live read pipeline
  // clears its own state on a null sessionId; this is the pane-local part).
  // Falls back to initialEmployee so a preselected contact survives the reset.
  useEffect(() => { if (!sessionId) setSelectedEmployee(initialEmployee ?? null) }, [sessionId, initialEmployee])

  return { selectedEmployee, setSelectedEmployee, pickerEmployees, employeeDisplayNames }
}
