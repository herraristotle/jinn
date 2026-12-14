import { describe, expect, it } from 'vitest'
import { engineSelectOptions, engineSupportsPty, type EnginesResponse } from '@/lib/engine-registry'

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

describe('engineSelectOptions', () => {
  it('keeps the configured default visible while the registry loads', () => {
    expect(engineSelectOptions(undefined, 'claude')).toEqual([
      { value: 'claude', label: 'Claude — loading engines…', disabled: false },
    ])
  })

  it('names a failed registry request instead of rendering a blank select', () => {
    expect(engineSelectOptions(undefined, 'codex', { error: true })).toEqual([
      { value: 'codex', label: 'Codex — engine registry unavailable', disabled: false },
    ])
  })

  it('adds a configured engine the gateway does not report', () => {
    const options = engineSelectOptions(registry(), 'pi')
    expect(options[0]).toEqual({
      value: 'pi',
      label: 'Pi — not reported by this gateway',
      disabled: false,
    })
    expect(options.map((option) => option.value)).toEqual(['pi', 'claude', 'codex'])
  })

  it('does not duplicate an engine the registry reports', () => {
    expect(engineSelectOptions(registry(), 'claude').map((option) => option.value)).toEqual(['claude', 'codex'])
  })
})
