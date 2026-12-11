
import { lazy, Suspense, useEffect, type ReactNode } from "react"
import { QueryClientProvider } from '@tanstack/react-query'
import { queryClient } from '@/lib/query-client'
import { ThemeProvider } from "@/routes/providers"
import { SettingsProvider, DocumentTitle, useSettings } from "@/routes/settings-provider"
import { useQueryInvalidation } from '@/hooks/use-query-invalidation'
import { useOrg } from '@/hooks/use-employees'
import { EmojiFavicon } from '@/components/emoji-favicon'
import { GatewayProvider } from '@/hooks/use-gateway'
import { AuthGate, AuthProvider } from "@/routes/auth-provider"
import { TalkOrbOverlay } from "@/components/talk/talk-orb-overlay"
import { TodoPrefixContext } from "@/components/chat/todo-prefix-context"
import { useTodoPrefixes } from "@/hooks/use-todo-prefixes"
import { PluginHostBridge } from "@/plugins/sdk/plugin-host-bridge"
import { PluginNotices } from "@/plugins/sdk/plugin-notices"
import { DiskPluginsBridge } from "@/plugins/disk-plugins-bridge"

const TalkContextBridge = lazy(() =>
  import("@/components/talk/context/talk-context-bridge").then((module) => ({
    default: module.TalkContextBridge,
  })),
)

/** Hydrate the local identity cache from the org roster. EmployeeAvatar reads
 *  `employeeOverrides` by name, so this is what makes an emoji chosen in one
 *  browser show up for every name-only avatar in another (issue #93). The
 *  employee YAML stays authoritative; a local pick with no server value is
 *  kept for installs that predate the field. */
function EmployeeEmojiSync() {
  const { data: org } = useOrg()
  const { settings, setEmployeeOverride } = useSettings()
  useEffect(() => {
    const employees = org?.employees
    if (!employees?.length) return
    for (const employee of employees) {
      const serverEmoji = employee.emoji
      if (!serverEmoji) continue
      if (settings.employeeOverrides[employee.name]?.emoji === serverEmoji) continue
      setEmployeeOverride(employee.name, { emoji: serverEmoji })
    }
  }, [org, settings.employeeOverrides, setEmployeeOverride])
  return null
}

function QueryInvalidationBridge() {
  useQueryInvalidation()
  return null
}

/** Off the first paint: the semantic snapshot exists for the Talk session, and
 *  Talk is off until the operator asks for it. Same gate as TalkOrbOverlay. */
function DeferredTalkContextBridge() {
  const { settings } = useSettings()
  if (!settings.talkOrb) return null
  return (
    <Suspense fallback={null}>
      <TalkContextBridge />
    </Suspense>
  )
}

/** Which 3-letter prefixes name a live board, app-wide: a Todo id reads as a
 *  mention in a chat message, a Todo body, and a comment alike, so the answer
 *  cannot belong to one route. */
function TodoMentionPrefixes({ children }: { children: ReactNode }) {
  const prefixes = useTodoPrefixes()
  return <TodoPrefixContext.Provider value={prefixes}>{children}</TodoPrefixContext.Provider>
}

export function ClientProviders({ children }: { children: ReactNode }) {
  return (
    <QueryClientProvider client={queryClient}>
      <ThemeProvider>
        <AuthProvider>
          <AuthGate>
            <SettingsProvider>
              <GatewayProvider>
                <TodoMentionPrefixes>{children}</TodoMentionPrefixes>
                <DeferredTalkContextBridge />
                {/* Above the router, so route changes never remount the orb. */}
                <TalkOrbOverlay />
                <DocumentTitle />
                <EmojiFavicon />
                <QueryInvalidationBridge />
                <EmployeeEmojiSync />
                {/* Before the host bridge, so the sink is registered by the
                    time a frame can route into it. */}
                <PluginNotices />
                <PluginHostBridge />
                {/* After the host bridge: a plugin's module body may read
                    host state the moment it evaluates. */}
                <DiskPluginsBridge />
              </GatewayProvider>
            </SettingsProvider>
          </AuthGate>
        </AuthProvider>
      </ThemeProvider>
    </QueryClientProvider>
  )
}
