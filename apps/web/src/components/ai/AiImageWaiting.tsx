import { useCallback, useId, useLayoutEffect, useRef, useState } from 'react'
import type { KeyboardEvent, RefObject } from 'react'
import { Gamepad2 } from 'lucide-react'
import { isComposingEvent } from '../../lib/editor/ime'
import { createFocusReturn } from '../../lib/focus'
import ArtIcon from '../ui/ArtIcon'
import SnakeGame from './SnakeGame'

type AiImageWaitingProps = {
  /** The prompt this illustration is being drawn from, when the turn has one. */
  prompt?: string
  /** The newest in-flight frame, if the server has painted one. */
  previewUrl?: string
  /** Re-enabled once the turn settles, so a focused game can hand focus back. */
  composerRef?: RefObject<HTMLTextAreaElement | null>
  /** Align the transcript's latest portion after the opened board has rendered. */
  onGameOpen: () => void
  /**
   * Offer the wait-time game. When false the card keeps its status and preview
   * but renders neither the launcher nor the board, and owns no key handling.
   */
  allowGame?: boolean
}

/**
 * `unopened` mounts no board at all; the first launch moves to `open`, and
 * closing only ever returns to `closed`. Both non-open states hide the same
 * mounted board, so closing the panel or a newer preview frame arriving never
 * resets a score or replays a start.
 */
type GameState = 'unopened' | 'open' | 'closed'

/**
 * The in-flight card while an illustration is being drawn.
 *
 * The game is opt-in and starts collapsed: the writer sees the prompt and the
 * newest frame first. Once launched, one board stays mounted (hidden when the
 * panel closes) so its state survives both closing the panel and new frames.
 * While the panel is open no preview is rendered: swapping the frame under the
 * pointer would move the board's own pixels, and the board must stay still.
 * Escape inside the open panel closes the panel only, never the dialog.
 */
export default function AiImageWaiting({ prompt, previewUrl, composerRef, onGameOpen, allowGame = true }: AiImageWaitingProps) {
  const [gameState, setGameState] = useState<GameState>('unopened')
  const gameOpen = allowGame && gameState === 'open'
  const cardRef = useRef<HTMLDivElement | null>(null)
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const focusReturn = useRef(createFocusReturn())
  const gameId = useId()

  const toggleGame = useCallback(() => {
    if (!allowGame) return
    setGameState((current) => (current === 'open' ? 'closed' : 'open'))
  }, [allowGame])

  // The card sits at the bottom of a pinned chat, so the panel that just opened
  // is usually partly below the fold. Align it after the opened board has
  // rendered: the transcript's late scroll state adds its own toolbar, so
  // measuring inside the layout pass would clip the board's controls.
  useLayoutEffect(() => {
    if (!gameOpen) return
    const frame = window.requestAnimationFrame(onGameOpen)
    return () => window.cancelAnimationFrame(frame)
  }, [gameOpen, onGameOpen])

  // A settled turn unmounts this card. If the writer was inside it, focus would
  // otherwise fall to <body>, so hand it back to the composer. The layout
  // cleanup runs while the card's DOM still exists, which is the only moment
  // "was focus inside?" can be answered; the frame after it lets a composer
  // that was disabled during the turn re-enable first.
  useLayoutEffect(() => {
    const card = cardRef.current
    const focus = focusReturn.current
    return () => {
      const active = typeof document === 'undefined' ? null : document.activeElement
      if (!card || !active || active === document.body || !card.contains(active)) return
      focus.record()
      window.requestAnimationFrame(() => {
        // Read at restore time: the composer keeps its node, but it stays
        // disabled until the settled turn has rendered.
        const composer = composerRef?.current
        // Restoring onto a detached or still-disabled composer would leave
        // focus on <body>; doing nothing there is the honest outcome.
        if (!composer || !composer.isConnected || composer.disabled) return
        focus.restore({ overlay: card, fallback: composer })
      })
    }
    // Mount only: the card's own lifetime is the scope being observed.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!allowGame || !gameOpen || event.key !== 'Escape' || isComposingEvent(event.nativeEvent)) return
    // The dialog owns Escape at large; an open game owns it inside the card.
    event.preventDefault()
    event.stopPropagation()
    setGameState('closed')
    triggerRef.current?.focus({ preventScroll: true })
  }

  const gameLabel = gameOpen ? (previewUrl ? '查看预览' : '收起游戏') : '玩贪吃蛇'

  return <div ref={cardRef} className="ai-generating" onKeyDown={onKeyDown}>
    <div className="ai-generating-head">
      <small className="ai-generating-status" role="status">
        <span className="motion-breathe" aria-hidden="true" />正在绘制这张插图…
      </small>
      {allowGame && <button
        ref={triggerRef}
        type="button"
        className="ai-generating-game"
        aria-expanded={gameOpen}
        aria-controls={gameId}
        onClick={toggleGame}
      >
        <ArtIcon name="waiting-snake" fallback={<Gamepad2 size={14} aria-hidden="true" />} />
        <span>{gameLabel}</span>
      </button>}
    </div>
    {!gameOpen && prompt && <p className="ai-generating-prompt">“{prompt}”</p>}
    {!gameOpen && previewUrl && <figure className="ai-generating-preview motion-rise">
      <img src={previewUrl} alt="正在生成的预览图" decoding="async" />
      <figcaption>生成预览</figcaption>
    </figure>}
    {allowGame && <div id={gameId} className={gameOpen ? 'motion-rise' : undefined} hidden={!gameOpen}>
      {gameState !== 'unopened' && <SnakeGame active={gameOpen} />}
    </div>}
  </div>
}