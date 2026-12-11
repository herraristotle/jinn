import { useCallback, useEffect, useRef, useState } from "react"
import { Check, ChevronDown, Filter, MoreHorizontal, X } from "lucide-react"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { EmployeeAvatar } from "@/components/ui/employee-avatar"
import { useSearchOverlay } from "@/components/search-overlay-context"
import type { Employee } from "@/lib/api"
import { activeFilterCount, type TodoFilters } from "@/lib/todos"
import { DATE_OPTIONS, DUE_OPTIONS, SOURCE_OPTIONS, STATUS_OPTIONS } from "./filter-options"
import { useLabelRegistry } from "./use-todos"
import { SearchLauncher } from "./search-launcher"
import { TodoFilterSheet } from "./todo-filter-sheet"

const MENU_CLASS =
  "w-[min(320px,calc(100vw-24px))] rounded-[var(--radius-xl)] border-0 bg-[var(--material-thick)] p-2 shadow-[var(--shadow-overlay)] backdrop-blur-xl"
const SUBMENU_CLASS =
  "max-h-[min(420px,70vh)] min-w-[220px] overflow-y-auto rounded-[var(--radius-lg)] border-0 bg-[var(--material-thick)] p-1.5 shadow-[var(--shadow-overlay)] backdrop-blur-xl"
const ITEM_CLASS =
  "min-h-11 cursor-pointer rounded-[10px] px-3 text-[length:var(--text-subheadline)] text-[var(--text-primary)] focus:bg-[var(--fill-secondary)]"

function MenuCheck({ on }: { on: boolean }) {
  return <Check size={14} strokeWidth={2.6} className={`ml-auto ${on ? "text-[var(--accent)]" : "opacity-0"}`} aria-hidden />
}

function ActiveChip({ label, onRemove }: { label: string; onRemove: () => void }) {
  return (
    <button
      type="button"
      aria-label={`Remove ${label}`}
      onClick={onRemove}
      className="inline-flex min-h-11 items-center gap-1.5 rounded-full bg-[var(--accent-fill)] px-3 text-[length:var(--text-footnote)] font-medium text-[var(--accent)] transition-colors hover:bg-[var(--fill-secondary)]"
    >
      {label}
      <X size={12} strokeWidth={2.4} aria-hidden />
    </button>
  )
}

/* ── Board filter row (mock board.html .filters — stage-A review F1) ────────
 * Quiet value-carrying chips left (Assignee · Label · Due), a ⋯ menu for the
 * remaining grammar (Source, Date, Department where scoped in), compact
 * right-aligned search. A SET chip turns accent (the mock's .chip.set) — the
 * chip itself is the active state for its dimension. */

function ValueChip({
  label,
  display,
  set,
  testId,
  children,
}: {
  label: string
  /** What the chip reads when set; falls back to the dimension name. */
  display?: React.ReactNode
  set: boolean
  testId: string
  children: React.ReactNode
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          aria-label={label}
          data-testid={testId}
          className={`focus-ring flex h-[30px] flex-none items-center gap-1.5 rounded-[15px] px-3 text-[13px] font-medium outline-none transition-colors ${
            set
              ? "bg-[var(--accent-fill)] text-[var(--accent)]"
              : "bg-[var(--fill-tertiary)] text-[var(--text-secondary)] hover:bg-[var(--fill-secondary)]"
          }`}
        >
          {set && display != null ? display : label}
          <ChevronDown
            size={10}
            strokeWidth={2.4}
            className={set ? "opacity-70" : "text-[var(--text-quaternary)]"}
            aria-hidden
          />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className={SUBMENU_CLASS}>
        {children}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

function BoardActiveChip({ label, onRemove }: { label: string; onRemove: () => void }) {
  return (
    <button
      type="button"
      aria-label={`Remove ${label}`}
      onClick={onRemove}
      className="focus-ring flex h-[30px] flex-none items-center gap-1.5 rounded-[15px] bg-[var(--accent-fill)] px-3 text-[13px] font-medium text-[var(--accent)] outline-none transition-colors hover:bg-[var(--fill-secondary)]"
    >
      {label}
      <X size={11} strokeWidth={2.4} aria-hidden />
    </button>
  )
}

const MOBILE_QUERY = "(max-width: 767px)"

function useIsTodoMobile() {
  const [mobile, setMobile] = useState(() => typeof window !== "undefined" && (window.matchMedia?.(MOBILE_QUERY).matches ?? false))
  useEffect(() => {
    const query = window.matchMedia?.(MOBILE_QUERY)
    if (!query) return
    const onChange = (event: MediaQueryListEvent) => setMobile(event.matches)
    query.addEventListener("change", onChange)
    return () => query.removeEventListener("change", onChange)
  }, [])
  return mobile
}

export function FilterBar({
  filters,
  onChange,
  employees,
  departments,
  byName,
  hideStatus,
  hideDepartment,
  board,
}: {
  filters: TodoFilters
  onChange: (next: TodoFilters) => void
  employees: Employee[]
  departments: string[]
  byName: Map<string, Employee>
  /** Board scopes own these dimensions (columns = status, a department board
   *  = its department), so their chips leave the menu there (slice 6). */
  hideStatus?: boolean
  hideDepartment?: boolean
  /** The board's filter row wears the mock geometry (chips left, compact
   *  right search — stage-A review F1); the legacy list keeps the search-led
   *  row until the stage-C cutover retires it. */
  board?: boolean
}) {
  const mobile = useIsTodoMobile()
  const labelRegistry = useLabelRegistry(!!board)
  const [mobileOpen, setMobileOpen] = useState(false)
  const filterTriggerRef = useRef<HTMLButtonElement>(null)
  const wasMobileRef = useRef(mobile)
  const filterTriggerOwnsFocusRef = useRef(false)
  const { openSearch } = useSearchOverlay()
  const openTodoSearch = useCallback((query?: string) => openSearch({ scope: "todo", query }), [openSearch])
  useEffect(() => {
    const releaseFocusOwnership = (event: FocusEvent | PointerEvent) => {
      const target = event.target
      if (target === filterTriggerRef.current) return
      if (event.type === "focusin" && target === document.body) return
      filterTriggerOwnsFocusRef.current = false
    }
    document.addEventListener("focusin", releaseFocusOwnership)
    document.addEventListener("pointerdown", releaseFocusOwnership, true)
    return () => {
      document.removeEventListener("focusin", releaseFocusOwnership)
      document.removeEventListener("pointerdown", releaseFocusOwnership, true)
    }
  }, [])
  useEffect(() => {
    const previousMobile = wasMobileRef.current
    const crossed = previousMobile !== mobile
    wasMobileRef.current = mobile
    if (!crossed) return
    const crossedToDesktopWithSheet = previousMobile && !mobile && mobileOpen
    if (crossedToDesktopWithSheet) {
      setMobileOpen(false)
    }
    const shouldTransfer = crossedToDesktopWithSheet || filterTriggerOwnsFocusRef.current
    if (!shouldTransfer) return
    queueMicrotask(() => filterTriggerRef.current?.focus())
  }, [mobile, mobileOpen])

  // `/` is the board's search shortcut, but only when nothing is being typed
  // into — inside a field it is just a slash.
  useEffect(() => {
    function handleKeyDown(e: KeyboardEvent) {
      if (e.key !== "/" || e.metaKey || e.ctrlKey || e.altKey) return
      const target = e.target as HTMLElement | null
      if (target && (target.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName))) return
      e.preventDefault()
      openTodoSearch()
    }
    window.addEventListener("keydown", handleKeyDown)
    return () => window.removeEventListener("keydown", handleKeyDown)
  }, [openTodoSearch])

  const ownFilterTriggerFocus = () => {
    filterTriggerOwnsFocusRef.current = true
  }

  const active = activeFilterCount(filters)
  const personName = filters.assignee ? (byName.get(filters.assignee)?.displayName ?? filters.assignee) : null
  const statusLabel = filters.status === "open" ? null : (STATUS_OPTIONS.find((s) => s.value === filters.status)?.label ?? filters.status)
  const sourceLabel = SOURCE_OPTIONS.find((s) => s.value === filters.source)?.label
  const dateLabel = DATE_OPTIONS.find((d) => d.value === filters.date)?.label
  const dueLabel = DUE_OPTIONS.find((d) => d.value === filters.due)?.label
  const setLabel = filters.label
    ? (labelRegistry.data ?? []).find((l) => l.name === filters.label || l.id === filters.label) ?? { name: filters.label, color: null }
    : null

  if (board && !mobile) {
    return (
      <div className="flex flex-wrap items-center gap-2" data-testid="todos-filters">
        <ValueChip label="Assignee" set={!!filters.assignee} display={personName} testId="filter-chip-assignee">
          <DropdownMenuItem className={ITEM_CLASS} onClick={() => onChange({ ...filters, assignee: undefined })}>
            Anyone<MenuCheck on={!filters.assignee} />
          </DropdownMenuItem>
          {employees.map((employee) => (
            <DropdownMenuItem key={employee.name} className={ITEM_CLASS} onClick={() => onChange({ ...filters, assignee: employee.name })}>
              <EmployeeAvatar name={employee.name} emoji={employee.emoji} size={20} fontSize={10} className="bg-[var(--fill-secondary)]" />
              {employee.displayName}<MenuCheck on={filters.assignee === employee.name} />
            </DropdownMenuItem>
          ))}
        </ValueChip>

        <ValueChip
          label="Label"
          set={!!filters.label}
          display={
            setLabel && (
              <span className="flex items-center gap-[5px]">
                <span className="size-[5px] rounded-full" style={{ background: setLabel.color ?? "currentColor" }} />
                {setLabel.name}
              </span>
            )
          }
          testId="filter-chip-label"
        >
          <DropdownMenuItem className={ITEM_CLASS} onClick={() => onChange({ ...filters, label: undefined })}>
            Any label<MenuCheck on={!filters.label} />
          </DropdownMenuItem>
          {(labelRegistry.data ?? []).map((label) => (
            <DropdownMenuItem key={label.id} className={ITEM_CLASS} onClick={() => onChange({ ...filters, label: label.name })}>
              <span className="size-[5px] rounded-full" style={{ background: label.color ?? "var(--text-quaternary)" }} />
              {label.name}<MenuCheck on={filters.label === label.name || filters.label === label.id} />
            </DropdownMenuItem>
          ))}
          {(labelRegistry.data ?? []).length === 0 && (
            <div className="px-3 py-2 text-[length:var(--text-caption1)] text-[var(--text-tertiary)]">No labels yet.</div>
          )}
        </ValueChip>

        <ValueChip label="Due" set={!!filters.due} display={dueLabel} testId="filter-chip-due">
          {DUE_OPTIONS.map((option) => (
            <DropdownMenuItem key={option.label} className={ITEM_CLASS} onClick={() => onChange({ ...filters, due: option.value })}>
              {option.label}<MenuCheck on={filters.due === option.value} />
            </DropdownMenuItem>
          ))}
        </ValueChip>

        {/* The rest of the platform's filter grammar, kept reachable. */}
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              aria-label="More filters"
              data-testid="filter-chip-more"
              className="focus-ring grid h-[30px] w-[34px] flex-none place-items-center rounded-[15px] bg-[var(--fill-tertiary)] text-[var(--text-tertiary)] outline-none transition-colors hover:bg-[var(--fill-secondary)] hover:text-[var(--text-secondary)]"
            >
              <MoreHorizontal size={14} aria-hidden />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" className={MENU_CLASS}>
            <DropdownMenuSub>
              <DropdownMenuSubTrigger className={ITEM_CLASS}>Source</DropdownMenuSubTrigger>
              <DropdownMenuSubContent className={SUBMENU_CLASS}>
                <DropdownMenuItem className={ITEM_CLASS} onClick={() => onChange({ ...filters, source: undefined })}>
                  Any source<MenuCheck on={!filters.source} />
                </DropdownMenuItem>
                {SOURCE_OPTIONS.map((option) => (
                  <DropdownMenuItem key={option.value} className={ITEM_CLASS} onClick={() => onChange({ ...filters, source: option.value })}>
                    {option.label}<MenuCheck on={filters.source === option.value} />
                  </DropdownMenuItem>
                ))}
              </DropdownMenuSubContent>
            </DropdownMenuSub>
            <DropdownMenuSub>
              <DropdownMenuSubTrigger className={ITEM_CLASS}>Date</DropdownMenuSubTrigger>
              <DropdownMenuSubContent className={SUBMENU_CLASS}>
                {DATE_OPTIONS.map((option) => (
                  <DropdownMenuItem key={option.label} className={ITEM_CLASS} onClick={() => onChange({ ...filters, date: option.value })}>
                    {option.label}<MenuCheck on={filters.date === option.value} />
                  </DropdownMenuItem>
                ))}
              </DropdownMenuSubContent>
            </DropdownMenuSub>
            {!hideDepartment && (
              <DropdownMenuSub>
                <DropdownMenuSubTrigger className={ITEM_CLASS}>Department</DropdownMenuSubTrigger>
                <DropdownMenuSubContent className={SUBMENU_CLASS}>
                  <DropdownMenuItem className={ITEM_CLASS} onClick={() => onChange({ ...filters, department: undefined })}>
                    Any department<MenuCheck on={!filters.department} />
                  </DropdownMenuItem>
                  {departments.map((department) => (
                    <DropdownMenuItem key={department} className={ITEM_CLASS} onClick={() => onChange({ ...filters, department })}>
                      {department.charAt(0).toUpperCase() + department.slice(1)}<MenuCheck on={filters.department === department} />
                    </DropdownMenuItem>
                  ))}
                </DropdownMenuSubContent>
              </DropdownMenuSub>
            )}
            {active > 0 && (
              <DropdownMenuItem className={`${ITEM_CLASS} mt-1 text-[var(--text-secondary)]`} onClick={() => onChange({ status: "open" })}>
                Clear all filters
              </DropdownMenuItem>
            )}
          </DropdownMenuContent>
        </DropdownMenu>

        {/* Dimensions living behind ⋯ surface their SET state inline. */}
        {sourceLabel && <BoardActiveChip label={sourceLabel} onRemove={() => onChange({ ...filters, source: undefined })} />}
        {filters.date && dateLabel && <BoardActiveChip label={dateLabel} onRemove={() => onChange({ ...filters, date: undefined })} />}
        {filters.department && !hideDepartment && (
          <BoardActiveChip
            label={filters.department.charAt(0).toUpperCase() + filters.department.slice(1)}
            onRemove={() => onChange({ ...filters, department: undefined })}
          />
        )}
        {/* Talk deep-links `?q=`. Without the old field there is nothing else
            on the board that shows it is set, or clears it. */}
        {filters.q && <BoardActiveChip label={`Matching "${filters.q}"`} onRemove={() => onChange({ ...filters, q: undefined })} />}

        <SearchLauncher
          className="ml-auto flex h-[30px] w-[190px] flex-none items-center gap-[7px] rounded-[15px] bg-[var(--fill-tertiary)] px-3"
          iconSize={13}
          labelClassName="min-w-0 flex-1 truncate text-left text-[13px] text-[var(--text-quaternary)]"
          onOpen={openTodoSearch}
        />
      </div>
    )
  }

  return (
    <div className="mb-5" data-testid="todos-filters">
      <div className="flex items-center gap-2">
        <SearchLauncher
          className="flex min-h-11 min-w-0 flex-1 items-center gap-2 rounded-[14px] bg-[var(--fill-tertiary)] px-3.5"
          iconSize={16}
          labelClassName="min-w-0 flex-1 truncate text-left text-[length:var(--text-subheadline)] text-[var(--text-quaternary)]"
          onOpen={openTodoSearch}
        />

        {mobile ? (
          <button
            ref={filterTriggerRef}
            type="button"
            aria-label="Filter todos"
            onClick={() => setMobileOpen(true)}
            onFocus={ownFilterTriggerFocus}
            className={`inline-flex min-h-11 flex-none items-center gap-2 rounded-[14px] px-3.5 text-[length:var(--text-subheadline)] font-medium transition-[background-color,color,transform] active:scale-[0.96] ${
              active > 0
                ? "bg-[var(--accent-fill)] text-[var(--accent)]"
                : "bg-[var(--fill-tertiary)] text-[var(--text-secondary)] hover:bg-[var(--fill-secondary)]"
            }`}
          >
            <Filter size={16} strokeWidth={1.9} aria-hidden />
            <span className="max-[420px]:sr-only">Filter</span>
            {active > 0 && <span className="tabular-nums">{active}</span>}
          </button>
        ) : (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <button
                ref={filterTriggerRef}
                type="button"
                aria-label="Filter todos"
                onFocus={ownFilterTriggerFocus}
                className={`inline-flex min-h-11 flex-none items-center gap-2 rounded-[14px] px-3.5 text-[length:var(--text-subheadline)] font-medium transition-colors ${
                  active > 0
                    ? "bg-[var(--accent-fill)] text-[var(--accent)]"
                    : "bg-[var(--fill-tertiary)] text-[var(--text-secondary)] hover:bg-[var(--fill-secondary)]"
                }`}
              >
                <Filter size={16} strokeWidth={1.9} aria-hidden />
                <span className="max-[420px]:sr-only">Filter</span>
                {active > 0 && <span className="tabular-nums">{active}</span>}
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className={MENU_CLASS}>
            <DropdownMenuLabel className="px-3 pb-1 pt-2 text-[length:var(--text-caption1)] font-semibold uppercase tracking-[0.06em] text-[var(--text-tertiary)]">
              Refine this view
            </DropdownMenuLabel>

            {!hideStatus && (
              <DropdownMenuSub>
                <DropdownMenuSubTrigger className={ITEM_CLASS}>Status</DropdownMenuSubTrigger>
                <DropdownMenuSubContent className={SUBMENU_CLASS}>
                  {STATUS_OPTIONS.map((option) => (
                    <DropdownMenuItem key={option.value} className={ITEM_CLASS} onClick={() => onChange({ ...filters, status: option.value })}>
                      {option.label}<MenuCheck on={filters.status === option.value} />
                    </DropdownMenuItem>
                  ))}
                </DropdownMenuSubContent>
              </DropdownMenuSub>
            )}

            <DropdownMenuSub>
              <DropdownMenuSubTrigger className={ITEM_CLASS}>Person</DropdownMenuSubTrigger>
              <DropdownMenuSubContent className={SUBMENU_CLASS}>
                <DropdownMenuItem className={ITEM_CLASS} onClick={() => onChange({ ...filters, assignee: undefined })}>
                  Anyone<MenuCheck on={!filters.assignee} />
                </DropdownMenuItem>
                {employees.map((employee) => (
                  <DropdownMenuItem key={employee.name} className={ITEM_CLASS} onClick={() => onChange({ ...filters, assignee: employee.name })}>
                    <EmployeeAvatar name={employee.name} emoji={employee.emoji} size={20} fontSize={10} className="bg-[var(--fill-secondary)]" />
                    {employee.displayName}<MenuCheck on={filters.assignee === employee.name} />
                  </DropdownMenuItem>
                ))}
              </DropdownMenuSubContent>
            </DropdownMenuSub>

            {!hideDepartment && (
              <DropdownMenuSub>
                <DropdownMenuSubTrigger className={ITEM_CLASS}>Department</DropdownMenuSubTrigger>
                <DropdownMenuSubContent className={SUBMENU_CLASS}>
                  <DropdownMenuItem className={ITEM_CLASS} onClick={() => onChange({ ...filters, department: undefined })}>
                    Any department<MenuCheck on={!filters.department} />
                  </DropdownMenuItem>
                  {departments.map((department) => (
                    <DropdownMenuItem key={department} className={ITEM_CLASS} onClick={() => onChange({ ...filters, department })}>
                      {department.charAt(0).toUpperCase() + department.slice(1)}<MenuCheck on={filters.department === department} />
                    </DropdownMenuItem>
                  ))}
                </DropdownMenuSubContent>
              </DropdownMenuSub>
            )}

            <DropdownMenuSub>
              <DropdownMenuSubTrigger className={ITEM_CLASS}>Source</DropdownMenuSubTrigger>
              <DropdownMenuSubContent className={SUBMENU_CLASS}>
                <DropdownMenuItem className={ITEM_CLASS} onClick={() => onChange({ ...filters, source: undefined })}>
                  Any source<MenuCheck on={!filters.source} />
                </DropdownMenuItem>
                {SOURCE_OPTIONS.map((option) => (
                  <DropdownMenuItem key={option.value} className={ITEM_CLASS} onClick={() => onChange({ ...filters, source: option.value })}>
                    {option.label}<MenuCheck on={filters.source === option.value} />
                  </DropdownMenuItem>
                ))}
              </DropdownMenuSubContent>
            </DropdownMenuSub>

            <DropdownMenuSub>
              <DropdownMenuSubTrigger className={ITEM_CLASS}>Date</DropdownMenuSubTrigger>
              <DropdownMenuSubContent className={SUBMENU_CLASS}>
                {DATE_OPTIONS.map((option) => (
                  <DropdownMenuItem key={option.label} className={ITEM_CLASS} onClick={() => onChange({ ...filters, date: option.value })}>
                    {option.label}<MenuCheck on={filters.date === option.value} />
                  </DropdownMenuItem>
                ))}
              </DropdownMenuSubContent>
            </DropdownMenuSub>

            {active > 0 && (
              <DropdownMenuItem className={`${ITEM_CLASS} mt-1 text-[var(--text-secondary)]`} onClick={() => onChange({ status: "open" })}>
                Clear all filters
              </DropdownMenuItem>
            )}
            </DropdownMenuContent>
          </DropdownMenu>
        )}
      </div>

      {active > 0 && (
        <div className="mt-2 flex min-w-0 flex-wrap items-center gap-1.5" aria-label="Active filters">
          {statusLabel && <ActiveChip label={`Status: ${statusLabel}`} onRemove={() => onChange({ ...filters, status: "open" })} />}
          {personName && <ActiveChip label={`Person: ${personName}`} onRemove={() => onChange({ ...filters, assignee: undefined })} />}
          {filters.department && (
            <ActiveChip
              label={`Department: ${filters.department.charAt(0).toUpperCase() + filters.department.slice(1)}`}
              onRemove={() => onChange({ ...filters, department: undefined })}
            />
          )}
          {sourceLabel && <ActiveChip label={`Source: ${sourceLabel}`} onRemove={() => onChange({ ...filters, source: undefined })} />}
          {filters.date && dateLabel && <ActiveChip label={`Date: ${dateLabel}`} onRemove={() => onChange({ ...filters, date: undefined })} />}
        </div>
      )}

      {mobile && mobileOpen && (
        <TodoFilterSheet
          filters={filters}
          onChange={onChange}
          employees={employees}
          departments={departments}
          byName={byName}
          onClose={() => setMobileOpen(false)}
          hideStatus={hideStatus}
          hideDepartment={hideDepartment}
          showLabelDue={board}
        />
      )}
    </div>
  )
}
