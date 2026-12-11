import { useEffect, useRef, useState } from "react"
import { api } from "@/lib/api"
import { cn } from "@/lib/utils"
import { EmojiPicker } from "@/components/ui/emoji-picker"
import { OPERATOR_DEFAULT_EMOJI } from "@/components/ui/employee-avatar"
import { useSettings } from "@/routes/settings-provider"
import { CONTROL_CLASS } from "./shared"

/* The two identity emoji controls in Branding. Each owns its picker state, so
 * the settings page carries one line per row instead of the whole popover. */

const LABEL_CLASS = "block text-[length:var(--text-caption1)] text-[var(--text-tertiary)] mb-[var(--space-1)]"
const SWATCH_CLASS =
  "flex size-[44px] cursor-pointer items-center justify-center rounded-[13px] border-none bg-[var(--fill-quaternary)] text-[26px] leading-none transition-colors hover:bg-[var(--fill-tertiary)]"

const PORTAL_DEFAULT_EMOJI = "\u{1F9DE}"
const ERROR_CLASS =
  "mt-[var(--space-2)] rounded-[var(--radius-lg)] p-[8px_10px] text-[length:var(--text-caption1)] text-[var(--system-red)]"
const ERROR_WASH = { background: "color-mix(in srgb, var(--system-red) 8%, transparent)" }

function EmojiSaveError({ what, error }: { what: string; error: string }) {
  return (
    <p role="alert" className={ERROR_CLASS} style={ERROR_WASH}>
      Could not save the {what} emoji: {error}. It is unchanged. Check that the gateway is
      running and pick again.
    </p>
  )
}

function EmojiFreeText({
  value,
  onChange,
  onCommit,
}: {
  value: string
  onChange: (value: string) => void
  onCommit: () => void
}) {
  return (
    <input
      type="text"
      className={cn(CONTROL_CLASS, "w-[96px] text-center")}
      placeholder={PORTAL_DEFAULT_EMOJI}
      value={value}
      onChange={(e) => onChange(e.target.value)}
      onBlur={onCommit}
    />
  )
}

/** The icon on the operator's own comments and messages. Persisted in gateway
 *  config rather than localStorage, so it follows them to any browser. */
export function OperatorEmojiRow() {
  const { settings, setOperatorEmoji } = useSettings()
  const [pickerOpen, setPickerOpen] = useState(false)
  const [saveError, setSaveError] = useState<string | null>(null)
  const latestSave = useRef(0)
  const current = settings.operatorEmoji ?? OPERATOR_DEFAULT_EMOJI

  const choose = (emoji: string) => {
    const previous = settings.operatorEmoji
    const save = ++latestSave.current
    setOperatorEmoji(emoji)
    setSaveError(null)
    setPickerOpen(false)
    // The gateway owns this setting, so a rejected write has to take the local
    // one back with it — otherwise the swatch shows a pick no browser will see.
    // Only the newest write may do that: an older one losing a race would undo
    // a pick the operator has since made and the gateway has since accepted.
    api.completeOnboarding({ operatorEmoji: emoji }).catch((err: unknown) => {
      if (save !== latestSave.current) return
      setOperatorEmoji(previous)
      setSaveError(err instanceof Error ? err.message : String(err))
    })
  }

  return (
    <div>
      <label className={LABEL_CLASS}>Operator Emoji</label>
      <div className="relative flex items-center">
        <button
          type="button"
          onClick={() => setPickerOpen(!pickerOpen)}
          aria-label="Choose operator emoji"
          aria-expanded={pickerOpen}
          className={SWATCH_CLASS}
        >
          {current}
        </button>
        {pickerOpen && (
          <EmojiPicker current={current} onSelect={choose} onClose={() => setPickerOpen(false)} />
        )}
      </div>
      {saveError && <EmojiSaveError what="operator" error={saveError} />}
    </div>
  )
}

/** One control instead of the old duplicate pair (a picker section + a raw text
 *  input both writing the same setting). The button opens the searchable picker;
 *  the small field still accepts free-form marks (letters, custom glyphs). */
function usePortalEmoji() {
  const { settings, setPortalEmoji } = useSettings()
  const [pickerOpen, setPickerOpen] = useState(false)
  const [draft, setDraft] = useState(settings.portalEmoji ?? "")
  const [saveError, setSaveError] = useState<string | null>(null)
  const latestSave = useRef(0)

  useEffect(() => {
    setDraft(settings.portalEmoji ?? "")
  }, [settings.portalEmoji])

  // The portal emoji is gateway config, not a browser preference: persist it the
  // same way the operator emoji does, and take the local pick back if the write
  // fails so no browser shows a value the company won't (issue #93).
  const save = (emoji: string | null) => {
    const previous = settings.portalEmoji
    const saveId = ++latestSave.current
    setPortalEmoji(emoji)
    setSaveError(null)
    api.completeOnboarding({ portalEmoji: emoji ?? "" }).catch((err: unknown) => {
      if (saveId !== latestSave.current) return
      setPortalEmoji(previous)
      setSaveError(err instanceof Error ? err.message : String(err))
    })
  }

  return {
    current: settings.portalEmoji ?? PORTAL_DEFAULT_EMOJI,
    pickerOpen,
    setPickerOpen,
    draft,
    setDraft,
    saveError,
    save,
  }
}

export function PortalEmojiRow() {
  const { current, pickerOpen, setPickerOpen, draft, setDraft, saveError, save } = usePortalEmoji()

  return (
    <div>
      <label className={LABEL_CLASS}>Portal Emoji</label>
      <div className="relative flex items-center gap-[var(--space-3)]">
        <button
          type="button"
          onClick={() => setPickerOpen(!pickerOpen)}
          aria-label="Choose portal emoji"
          aria-expanded={pickerOpen}
          className={SWATCH_CLASS}
        >
          {current}
        </button>
        <EmojiFreeText value={draft} onChange={setDraft} onCommit={() => save(draft || null)} />
        {pickerOpen && (
          <EmojiPicker
            current={current}
            onSelect={(emoji) => {
              save(emoji)
              setPickerOpen(false)
            }}
            onClose={() => setPickerOpen(false)}
          />
        )}
      </div>
      {saveError && <EmojiSaveError what="portal" error={saveError} />}
    </div>
  )
}
