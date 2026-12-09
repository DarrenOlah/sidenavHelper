import { useEffect, useRef, useState } from 'react'

// The tool-wide actions, pinned above step 1 so they're hard to miss: an optional
// "Reset settings" (look only, keeps content) and "Discard and start over", which
// asks for confirmation inline first because it can't be undone.
// Copied from componentHelper (heroHelper has a copy too) — keep them in sync.

interface ToolActionsProps {
  /** True when there's work to lose; otherwise Discard is disabled. */
  canDiscard: boolean
  onDiscard: () => void
  /** Completes "Discard …?", e.g. "every slide and setting". */
  discardWhat: string
  /** Omit for tools without look settings. */
  onResetSettings?: () => void
  /** False when the settings are already the defaults. */
  canResetSettings?: boolean
  /** Tooltip saying what the reset touches and what it keeps. */
  resetHint?: string
}

const btn = 'px-3 py-1 rounded-lg border text-xs font-medium transition-colors disabled:opacity-40 disabled:cursor-not-allowed'

export function ToolActions({
  canDiscard,
  onDiscard,
  discardWhat,
  onResetSettings,
  canResetSettings = true,
  resetHint,
}: ToolActionsProps) {
  const [confirming, setConfirming] = useState(false)
  const confirmRef = useRef<HTMLButtonElement | null>(null)
  const discardRef = useRef<HTMLButtonElement | null>(null)
  const wasConfirming = useRef(false)

  // Focus the confirm button when asking; return focus to Discard when done.
  useEffect(() => {
    if (confirming) confirmRef.current?.focus()
    else if (wasConfirming.current) discardRef.current?.focus()
    wasConfirming.current = confirming
  }, [confirming])

  if (confirming && canDiscard) {
    return (
      <div className="mb-2 flex">
        <div
          role="alertdialog"
          aria-labelledby="tool-actions-confirm"
          onKeyDown={e => { if (e.key === 'Escape') setConfirming(false) }}
          className="flex flex-wrap items-center gap-2 px-3 py-0.5 rounded-lg border border-red-200 bg-red-50 text-xs"
        >
          <span id="tool-actions-confirm" className="text-red-700 font-medium">
            Discard {discardWhat}? This can’t be undone.
          </span>
          <button
            ref={confirmRef}
            type="button"
            onClick={() => { setConfirming(false); onDiscard() }}
            className="px-3 py-0.5 rounded-md bg-red-600 text-white font-medium hover:bg-red-700"
          >
            Discard
          </button>
          <button
            type="button"
            onClick={() => setConfirming(false)}
            className="px-3 py-0.5 rounded-md border border-gray-300 bg-white text-gray-700 font-medium hover:bg-gray-50"
          >
            Keep working
          </button>
        </div>
      </div>
    )
  }

  return (
    <div className="mb-2 flex flex-wrap items-center gap-2">
      {onResetSettings && (
        <button
          type="button"
          onClick={onResetSettings}
          disabled={!canResetSettings}
          title={canResetSettings ? resetHint : 'Settings are already at their defaults'}
          className={`${btn} border-gray-300 bg-white text-gray-600 enabled:hover:bg-gray-50`}
        >
          ↺ Reset settings
        </button>
      )}
      <button
        ref={discardRef}
        type="button"
        onClick={() => setConfirming(true)}
        disabled={!canDiscard}
        title={canDiscard ? `Clears ${discardWhat}` : 'Nothing to discard yet'}
        className={`${btn} border-red-300 bg-white text-red-700 enabled:hover:bg-red-50`}
      >
        ✕ Discard and start over
      </button>
    </div>
  )
}
