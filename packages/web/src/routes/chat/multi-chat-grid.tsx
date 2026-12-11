import type { ComponentProps, ReactNode } from 'react'
import { ChatPane } from '@/components/chat/chat-pane'
import { resolvePaneTitle, safePaneTitle } from '@/components/chat/chat-pane-title-bar'
import { FileOpenContext } from '@/components/chat/file-open-context'
import type { CommsPeekData } from '@/components/chat/thread-peek'
import type { DelegatedActivity } from '@/lib/api'
import { engineSupportsPty } from '@/lib/engine-registry'
import type { ViewMode } from '@/lib/view-mode'
import { ChatGrid } from './chat-grid'
import { deriveChatGridIds } from './grid-placement'
import { SessionPicker } from './session-picker'
import type { SessionMeta } from './use-chat-pane-state'

type PaneProps = ComponentProps<typeof ChatPane>
type PaneMetaUpdate = Parameters<NonNullable<PaneProps['onSessionMetaChange']>>[0]
type PaneRuntime = Pick<PaneProps, 'portalName' | 'subscribe' | 'engineRegistry' | 'connectionSeq' | 'skillsVersion' | 'events'>

export { deriveChatGridIds } from './grid-placement'

interface MultiChatGridProps {
  sessionIds: string[]
  focusedId: string | null
  primary: {
    paneKey: string
    sessionId: string | null
    pendingUserMessage: PaneProps['pendingUserMessage']
    initialEmployee: PaneProps['initialEmployee']
    onSessionCreated: PaneProps['onSessionCreated']
    viewMode: ViewMode
    focusTrigger: number
    delegatedActivity: DelegatedActivity | null | undefined
    /** Closes a sessionless composer pane, which owns no working-set member. */
    onClose?: () => void
  }
  viewport: { width: number; height: number; mobile?: boolean }
  metaById: Record<string, SessionMeta>
  sessionTitleFor: (sessionId: string) => unknown
  runtime: PaneRuntime
  sessionActions?: PaneProps['sessionActions']
  backToFor?: (sessionId: string) => PaneProps['paneBackTo']
  copiedSessionId?: string | null
  scrollTopFor: (sessionId: string) => number | undefined
  viewModeFor: (sessionId: string) => ViewMode
  focusTriggerFor: (sessionId: string) => number
  delegatedActivityFor: (sessionId: string) => DelegatedActivity | null | undefined
  onFocus: (sessionId: string) => void
  onRemove: (sessionId: string) => void
  onMeta: (sessionId: string, meta: PaneMetaUpdate) => void
  onNewMeta: (meta: PaneMetaUpdate) => void
  onOpenFile: (sessionId: string, path: string) => void
  onPeek: (sessionId: string, peek: CommsPeekData) => void
  onNewChat: PaneProps['onNewChat']
  onRefresh: PaneProps['onRefresh']
  onContentReady: PaneProps['onContentReady']
  onStartFreshChat: PaneProps['onStartFreshChat']
  pickerPane?: {
    paneKey: string
    onPick: (sessionId: string) => void
    onSessionCreated: NonNullable<PaneProps['onSessionCreated']>
    onClose: () => void
  }
}

function sessionForGridId(props: MultiChatGridProps, gridId: string): string | null {
  if (gridId === props.primary.paneKey) return props.primary.sessionId
  return gridId === props.pickerPane?.paneKey ? null : gridId
}

function viewModeForPane(owner: MultiChatGridProps, sessionId: string | null, cliAvailable: boolean | undefined): ViewMode {
  if (!sessionId) return owner.primary.viewMode
  // Unknown (registry loading) keeps the persisted view; only a known non-PTY
  // engine coerces to chat (#122).
  return cliAvailable === false ? 'chat' : owner.viewModeFor(sessionId)
}

function focusTriggerForPane(owner: MultiChatGridProps, sessionId: string | null): number {
  return sessionId ? owner.focusTriggerFor(sessionId) : owner.primary.focusTrigger
}

function delegatedActivityForPane(owner: MultiChatGridProps, sessionId: string | null) {
  return sessionId ? owner.delegatedActivityFor(sessionId) : owner.primary.delegatedActivity
}

function updatePaneMeta(owner: MultiChatGridProps, sessionId: string | null, update: PaneMetaUpdate): void {
  // The payload wins: a pane can change identity without remounting (composer
  // adoption), so the id captured in this closure may already be a step behind.
  const owningId = update.sessionId || sessionId
  if (owningId) owner.onMeta(owningId, update)
  else owner.onNewMeta(update)
}

function paneScrollTop(owner: MultiChatGridProps, sessionId: string | null): number | undefined {
  return sessionId ? owner.scrollTopFor(sessionId) : undefined
}

function panePeek(owner: MultiChatGridProps, sessionId: string | null): PaneProps['onPeek'] {
  return sessionId ? (peek) => owner.onPeek(sessionId, peek) : undefined
}

function paneCliAvailable(owner: MultiChatGridProps, sessionId: string | null): boolean | undefined {
  const engine = sessionId ? owner.metaById[sessionId]?.engine : undefined
  return engineSupportsPty(owner.runtime.engineRegistry, engine)
}

function titleForGridId(owner: MultiChatGridProps, gridId: string): string {
  const sessionId = sessionForGridId(owner, gridId)
  if (!sessionId) return gridId === owner.pickerPane?.paneKey ? 'Open chat' : 'New chat'
  return resolvePaneTitle(owner.metaById[sessionId]?.title, owner.sessionTitleFor(sessionId))
}

function removeGridPane(owner: MultiChatGridProps, gridId: string): void {
  if (gridId === owner.pickerPane?.paneKey) {
    owner.pickerPane.onClose()
    return
  }
  const sessionId = sessionForGridId(owner, gridId)
  if (sessionId) owner.onRemove(sessionId)
  // The composer pane has no session to remove: closing it hands the route back
  // to a live pane, which is what stops the grid reserving a composer slot.
  else if (gridId === owner.primary.paneKey) owner.primary.onClose?.()
}

function paneChrome(owner: MultiChatGridProps, sessionId: string | null): Pick<PaneProps, 'sessionActions' | 'paneBackTo' | 'copyNotice'> {
  return {
    sessionActions: owner.sessionActions,
    paneBackTo: sessionId ? owner.backToFor?.(sessionId) : undefined,
    copyNotice: Boolean(sessionId && owner.copiedSessionId === sessionId),
  }
}

function GridChatPane({
  gridId,
  active,
  owner,
  multiPane,
}: {
  gridId: string
  active: boolean
  owner: MultiChatGridProps
  multiPane: boolean
}) {
  const sessionId = sessionForGridId(owner, gridId)
  const primary = gridId === owner.primary.paneKey
  const pickerPane = gridId === owner.pickerPane?.paneKey ? owner.pickerPane : undefined
  const cliAvailable = paneCliAvailable(owner, sessionId)
  const pane = (
    <ChatPane
      {...owner.runtime}
      {...paneChrome(owner, sessionId)}
      sessionId={sessionId}
      initialScrollTop={paneScrollTop(owner, sessionId)}
      initialEmployee={primary ? owner.primary.initialEmployee : undefined}
      isActive={active}
      multiPane={multiPane}
      paneTitle={titleForGridId(owner, gridId)}
      paneEmployee={sessionId ? safePaneTitle(owner.metaById[sessionId]?.employee) : undefined}
      onClose={() => removeGridPane(owner, gridId)}
      onFocus={() => { if (sessionId) owner.onFocus(sessionId) }}
      onSessionCreated={primary ? owner.primary.onSessionCreated : pickerPane?.onSessionCreated}
      onNewChat={owner.onNewChat}
      onSessionMetaChange={(update) => updatePaneMeta(owner, sessionId, update)}
      onRefresh={owner.onRefresh}
      viewMode={viewModeForPane(owner, sessionId, cliAvailable)}
      focusTrigger={focusTriggerForPane(owner, sessionId)}
      pendingUserMessage={primary ? owner.primary.pendingUserMessage : undefined}
      onPeek={panePeek(owner, sessionId)}
      onContentReady={owner.onContentReady}
      delegatedActivity={delegatedActivityForPane(owner, sessionId)}
      onStartFreshChat={owner.onStartFreshChat}
      newChatEmptyState={pickerPane ? <SessionPicker onPick={pickerPane.onPick} /> : undefined}
    />
  )
  return (
    <FileOpenContext.Provider value={(path) => { if (sessionId) owner.onOpenFile(sessionId, path) }}>
      {pane}
    </FileOpenContext.Provider>
  )
}

function MobileThreadCrossfade({ paneId, children }: { paneId: string; children: ReactNode }) {
  return (
    <div
      key={paneId}
      data-mobile-thread-pane={paneId}
      className="flex min-h-0 flex-1 overflow-hidden animate-[jinn-mobile-chat-crossfade_var(--duration-base)_var(--ease-smooth)] motion-reduce:animate-none"
    >
      {children}
    </div>
  )
}

function maybeCrossfadeMobileThread(mobile: boolean | undefined, paneId: string, grid: ReactNode): ReactNode {
  return mobile ? <MobileThreadCrossfade paneId={paneId}>{grid}</MobileThreadCrossfade> : grid
}

function focusedGridId(primaryKey: string, primarySessionId: string | null, focusedId: string | null): string {
  return !primarySessionId || focusedId === primarySessionId ? primaryKey : focusedId ?? primaryKey
}

export function MultiChatGrid(props: MultiChatGridProps) {
  const primaryKey = props.primary.paneKey
  const mobilePickerKey = props.viewport.mobile ? props.pickerPane?.paneKey : undefined
  const gridIds = deriveChatGridIds({
    sessionIds: props.sessionIds,
    primaryPaneKey: primaryKey,
    primarySessionId: props.primary.sessionId,
    pickerPaneKey: props.pickerPane?.paneKey,
    mobile: props.viewport.mobile,
  })
  const focusedGridIdValue = mobilePickerKey ?? focusedGridId(primaryKey, props.primary.sessionId, props.focusedId)

  const grid = (
    <ChatGrid
      sessionIds={gridIds}
      focusedId={focusedGridIdValue}
      width={props.viewport.width}
      height={props.viewport.height}
      onFocus={(gridId) => {
        const sessionId = sessionForGridId(props, gridId)
        if (sessionId) props.onFocus(sessionId)
      }}
      renderPane={(gridId, active) => <GridChatPane gridId={gridId} active={active} owner={props} multiPane={gridIds.length > 1} />}
    />
  )
  return maybeCrossfadeMobileThread(props.viewport.mobile, focusedGridIdValue, grid)
}
