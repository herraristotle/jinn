import { describe, expect, it } from 'vitest'
import { engineSupportsPty, type EnginesResponse } from '@/lib/engine-registry'

function registry(): EnginesResponse {
  const entry = (name: string, supportsPty: boolean) => ({
    name,
    available: true,
    defaultModel: 'm',
    effortMechanism: 'none' as const,
    models: [],
    supportsPty,
  })
  return {
    default: 'claude',
    engines: { claude: entry('claude', true), codex: entry('codex', false) },
  }
}

describe('engineSupportsPty', () => {
  it('reports the registry answer when it has one', () => {
    expect(engineSupportsPty(registry(), 'claude')).toBe(true)
    expect(engineSupportsPty(registry(), 'codex')).toBe(false)
  })

  it('keeps an unknown registry distinct from a known non-PTY engine', () => {
    // #122: collapsing these two to false silently forced chat mode and
    // downgraded sends while /api/engines was still in flight.
    expect(engineSupportsPty(undefined, 'claude')).toBeUndefined()
    expect(engineSupportsPty(registry(), 'codex')).toBe(false)
  })

  it('treats no engine as PTY-capable', () => {
    expect(engineSupportsPty(undefined, undefined)).toBe(true)
    expect(engineSupportsPty(registry(), '')).toBe(true)
  })
})
