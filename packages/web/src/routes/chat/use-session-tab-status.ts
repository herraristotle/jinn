import { useEffect } from 'react'
import type { GatewayEvent, GatewayEventListener } from '@jinn/gateway-events'
import { invalidateLiveSessionSnapshot } from '@/hooks/use-live-session'
import type { SessionTab } from '@/hooks/use-chat-tabs'

// Subscribe to session lifecycle events so chat tabs reflect real-time
// running/idle/error status, get their label updated on rename, and close
// automatically when the underlying session is deleted (e.g. from sidebar
// bulk-delete or another client). Without this, `status: 'running'` set by
// handleSessionCreated never flips back, leaving a stale blue dot.
export function useSessionTabStatus({
  subscribe,
  updateTabStatus,
  closeTabBySessionId,
}: {
  subscribe: (fn: GatewayEventListener) => () => void
  updateTabStatus: (sessionId: string, updates: Partial<SessionTab>) => void
  closeTabBySessionId: (sessionId: string) => void
}) {
  useEffect(() => {
    const unsub = subscribe((frame: GatewayEvent) => {
      const { event, payload } = frame
      const p = (payload || {}) as { sessionId?: string; title?: string }
      const sid = p.sessionId
      if (!sid) return
      switch (event) {
        case 'session:started':
          updateTabStatus(sid, { status: 'running' })
          break
        case 'session:completed':
        case 'session:stopped':
          updateTabStatus(sid, { status: 'idle' })
          break
        case 'session:deleted':
          closeTabBySessionId(sid)
          break
        case 'session:updated':
          // Gateway currently emits {sessionId} only — handle title defensively
          // in case future emitters carry it. Stale labels after rename are
          // also reconciled when the sessions list refreshes.
          if (p.title) updateTabStatus(sid, { label: p.title })
          break
        default:
          return
      }
      // Every event above changed the session, so its snapshot is dropped: one
      // that changed while no pane for it was mounted — a child that STARTED
      // while its peek was closed included — takes a cold fetch on the next
      // visit instead of trusting a stale snapshot. The MOUNTED pane is
      // unaffected: it heard the same event and rewrites its own snapshot.
      invalidateLiveSessionSnapshot(sid)
    })
    return unsub
  }, [subscribe, updateTabStatus, closeTabBySessionId])
}
