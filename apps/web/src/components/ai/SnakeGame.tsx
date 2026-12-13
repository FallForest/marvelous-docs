import { useCallback, useEffect, useId, useRef, useState } from 'react'
import type { KeyboardEvent, PointerEvent } from 'react'
import { ArrowDown, ArrowLeft, ArrowRight, ArrowUp, Pause, Play, RotateCcw } from 'lucide-react'
import { isComposingEvent } from '../../lib/editor/ime'

const COLS = 18
const ROWS = 11
const TICK_MS = 170
const START_SCORE = 0
const SWIPE_THRESHOLD = 18

type Point = { x: number; y: number }
type Direction = 'up' | 'down' | 'left' | 'right'
type Status = 'ready' | 'running' | 'paused' | 'over'
type GameState = {
  snake: Point[]
  food: Point
  direction: Direction
  score: number
  status: Status
  started: boolean
}

const VECTORS: Record<Direction, Point> = {
  up: { x: 0, y: -1 },
  down: { x: 0, y: 1 },
  left: { x: -1, y: 0 },
  right: { x: 1, y: 0 },
}

const OPPOSITE: Record<Direction, Direction> = {
  up: 'down',
  down: 'up',
  left: 'right',
  right: 'left',
}

const samePoint = (a: Point, b: Point) => a.x === b.x && a.y === b.y

function placeFood(snake: Point[]): Point {
  const blocked = new Set(snake.map((segment) => segment.x + ',' + segment.y))
  for (let attempt = 0; attempt < 500; attempt += 1) {
    const point = { x: Math.floor(Math.random() * COLS), y: Math.floor(Math.random() * ROWS) }
    if (!blocked.has(point.x + ',' + point.y)) return point
  }
  for (let y = 0; y < ROWS; y += 1) {
    for (let x = 0; x < COLS; x += 1) {
      if (!blocked.has(x + ',' + y)) return { x, y }
    }
  }
  return { x: 0, y: 0 }
}

function freshGame(running: boolean): GameState {
  const snake = [{ x: 5, y: 5 }, { x: 4, y: 5 }, { x: 3, y: 5 }]
  return {
    snake,
    food: placeFood(snake),
    direction: 'right',
    score: START_SCORE,
    status: running ? 'running' : 'ready',
    started: running,
  }
}

const ACTION_LABEL = {
  ready: '开始游戏',
  paused: '继续游戏',
  over: '再来一局',
} as const

const STATE_LABEL: Record<Status, string> = {
  ready: '准备',
  running: '进行中',
  paused: '暂停',
  over: '结束',
}

/**
 * A deliberately small, optional Snake game shown only while an image is in
 * flight. It uses the existing snake-free board state, no artwork, and scopes
 * every key handler to its own focusable surface: arrows elsewhere in the
 * dialog (including the composer) are untouched.
 *
 * While `active` is false (the hosting panel is collapsed) the timer is
 * cleared and a running round is paused in place: score and position are kept,
 * the buffered turn is dropped, and reopening never fast-forwards the round.
 */
export default function SnakeGame({
  autoStart = false,
  active = true,
}: {
  autoStart?: boolean
  active?: boolean
}) {
  const [game, setGame] = useState<GameState>(() => freshGame(autoStart && active))
  const pendingDirectionRef = useRef<Direction | null>(null)
  const surfaceRef = useRef<HTMLDivElement | null>(null)
  const swipeRef = useRef<{ pointerId: number; x: number; y: number } | null>(null)
  const instructionsId = useId()

  const canPlay = active && game.status === 'running'

  const turn = useCallback((direction: Direction) => {
    // Compare against the direction actually applied on the last tick, not a
    // key that is still buffered, and never queue more than one turn per tick.
    if (!active || game.status !== 'running') return
    if (direction === game.direction || direction === OPPOSITE[game.direction]) return
    if (pendingDirectionRef.current !== null) return
    pendingDirectionRef.current = direction
  }, [active, game.direction, game.status])

  const start = useCallback(() => {
    // A collapsed panel must never silently start or resume a round.
    if (!active) return
    pendingDirectionRef.current = null
    setGame((current) => {
      if (current.status === 'over') return freshGame(true)
      return { ...current, status: 'running', started: true }
    })
    surfaceRef.current?.focus({ preventScroll: true })
  }, [active])

  const restart = useCallback(() => {
    if (!active) return
    pendingDirectionRef.current = null
    swipeRef.current = null
    setGame(freshGame(true))
    surfaceRef.current?.focus({ preventScroll: true })
  }, [active])

  const toggle = useCallback(() => {
    if (!active) return
    pendingDirectionRef.current = null
    if (game.status === 'running') {
      swipeRef.current = null
      setGame((current) => (current.status === 'running' ? { ...current, status: 'paused' } : current))
      // Pausing swaps the pause button for the overlay's start button, so the
      // control that was just pressed is unmounted. Move focus to the surface
      // first: Escape and the arrows keep working instead of falling to <body>.
      surfaceRef.current?.focus({ preventScroll: true })
      return
    }
    start()
  }, [active, game.status, start])

  // Going inactive pauses a live round without touching score, snake or food.
  useEffect(() => {
    if (active) return
    pendingDirectionRef.current = null
    swipeRef.current = null
    setGame((current) => (current.status === 'running' ? { ...current, status: 'paused' } : current))
  }, [active])

  useEffect(() => {
    if (!canPlay) return
    const timer = window.setInterval(() => {
      // Consume at most one buffered turn per tick, outside the state updater so
      // the updater stays pure under StrictMode's double invocation.
      const buffered = pendingDirectionRef.current
      pendingDirectionRef.current = null
      setGame((current) => {
        if (current.status !== 'running') return current
        const direction = buffered && buffered !== OPPOSITE[current.direction] ? buffered : current.direction
        const vector = VECTORS[direction]
        const head = current.snake[0]
        if (!head) return current
        const next = { x: head.x + vector.x, y: head.y + vector.y }
        const hitsWall = next.x < 0 || next.x >= COLS || next.y < 0 || next.y >= ROWS
        const hitsBody = current.snake.some((segment, index) => index < current.snake.length - 1 && samePoint(segment, next))
        if (hitsWall || hitsBody) return { ...current, status: 'over' }
        const ate = samePoint(next, current.food)
        const snake = [next, ...current.snake]
        if (!ate) snake.pop()
        return {
          ...current,
          direction,
          snake,
          score: current.score + (ate ? 10 : 0),
          food: ate ? placeFood(snake) : current.food,
        }
      })
    }, TICK_MS)
    return () => window.clearInterval(timer)
  }, [canPlay])

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.altKey || event.ctrlKey || event.metaKey) return
    // A key that belongs to an IME candidate window is not a game key.
    if (isComposingEvent(event.nativeEvent)) return
    // Only the board itself owns these keys: buttons inside the board keep
    // their native Enter/Space activation and the dialog keeps its Escape.
    if (event.target !== event.currentTarget) return
    if (event.key === ' ') {
      event.preventDefault()
      if (!event.repeat) toggle()
      return
    }
    const key = event.key.toLowerCase()
    const direction: Direction | null = key === 'arrowup' || key === 'w' ? 'up'
      : key === 'arrowdown' || key === 's' ? 'down'
        : key === 'arrowleft' || key === 'a' ? 'left'
          : key === 'arrowright' || key === 'd' ? 'right'
            : null
    if (!direction) return
    event.preventDefault()
    turn(direction)
  }

  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    // Swipes are for touch and pen; a mouse drag would fight text selection and
    // the desktop keyboard already covers this.
    if (!canPlay || event.pointerType === 'mouse' || event.button !== 0) return
    swipeRef.current = { pointerId: event.pointerId, x: event.clientX, y: event.clientY }
    try {
      event.currentTarget.setPointerCapture(event.pointerId)
    } catch {
      // Capture is best-effort: a lost pointer still falls back to bubbling.
    }
  }

  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    const swipe = swipeRef.current
    if (!swipe || swipe.pointerId !== event.pointerId) return
    if (!canPlay) {
      swipeRef.current = null
      return
    }
    const dx = event.clientX - swipe.x
    const dy = event.clientY - swipe.y
    if (Math.max(Math.abs(dx), Math.abs(dy)) < SWIPE_THRESHOLD) return
    const direction: Direction = Math.abs(dx) >= Math.abs(dy)
      ? (dx > 0 ? 'right' : 'left')
      : (dy > 0 ? 'down' : 'up')
    // Re-anchor so a long drag can chain into the next turn.
    swipeRef.current = { pointerId: event.pointerId, x: event.clientX, y: event.clientY }
    turn(direction)
  }

  const endSwipe = (event: PointerEvent<HTMLDivElement>) => {
    const swipe = swipeRef.current
    if (!swipe || swipe.pointerId !== event.pointerId) return
    swipeRef.current = null
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId)
    }
  }

  // A pause, a collapse or a new round invalidates any in-flight gesture.
  useEffect(() => {
    if (game.status === 'running') return
    swipeRef.current = null
  }, [game.status])

  const snakeCells = new Map<string, number>()
  game.snake.forEach((segment, index) => snakeCells.set(segment.x + ',' + segment.y, index))
  const overlayLabel = game.status === 'paused' ? ACTION_LABEL.paused
    : game.status === 'over' ? ACTION_LABEL.over
      : ACTION_LABEL.ready
  const surfaceClass = 'ai-snake-surface' + (game.status === 'running' ? ' is-playing' : '')

  return <section className="ai-snake" aria-label="等待插图时的小游戏">
    <header className="ai-snake-head">
      <div>
        <b>等图小游戏</b>
        <p id={instructionsId}>方向键、WASD 或滑动控制。</p>
      </div>
      <div className="ai-snake-score" aria-live="polite"><span>得分</span><strong>{game.score}</strong><small>{STATE_LABEL[game.status]}</small></div>
    </header>

    <div
      ref={surfaceRef}
      className={surfaceClass}
      tabIndex={0}
      role="group"
      aria-label="贪吃蛇游戏区域，空格键开始、暂停或继续"
      aria-describedby={instructionsId}
      onKeyDown={onKeyDown}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={endSwipe}
      onPointerCancel={endSwipe}
      onClick={(event) => {
        if ((event.target as HTMLElement).closest('button')) return
        surfaceRef.current?.focus({ preventScroll: true })
      }}
    >
      <div className="ai-snake-board" aria-hidden="true">
        {Array.from({ length: ROWS * COLS }, (_, index) => {
          const x = index % COLS
          const y = Math.floor(index / COLS)
          const snakeIndex = snakeCells.get(x + ',' + y)
          const food = samePoint(game.food, { x, y })
          const classes = ['ai-snake-cell']
          if (snakeIndex !== undefined) classes.push(snakeIndex === 0 ? 'is-head' : 'is-body')
          if (food) classes.push('is-food')
          return <span key={index} className={classes.join(' ')} />
        })}
      </div>
      {game.status !== 'running' && <div className="ai-snake-overlay">
        <button type="button" className="ai-game-primary" disabled={!active} onClick={(event) => { event.stopPropagation(); start() }}>
          {game.status === 'over' ? <RotateCcw size={15} /> : <Play size={15} />}{overlayLabel}
        </button>
      </div>}
    </div>

    <div className="ai-snake-controls">
      <div className="ai-snake-actions">
        {game.status === 'running' && <button type="button" disabled={!active} onClick={toggle}><Pause size={15} />暂停</button>}
        {game.started && game.status !== 'over' && <button type="button" disabled={!active} onClick={restart}><RotateCcw size={15} />重新开始</button>}
      </div>
      <div className="ai-snake-dpad" role="group" aria-label="方向控制">
        <button type="button" className="up" aria-label="向上" title="向上" disabled={!canPlay} onClick={() => turn('up')}><ArrowUp size={17} /></button>
        <button type="button" className="left" aria-label="向左" title="向左" disabled={!canPlay} onClick={() => turn('left')}><ArrowLeft size={17} /></button>
        <button type="button" className="right" aria-label="向右" title="向右" disabled={!canPlay} onClick={() => turn('right')}><ArrowRight size={17} /></button>
        <button type="button" className="down" aria-label="向下" title="向下" disabled={!canPlay} onClick={() => turn('down')}><ArrowDown size={17} /></button>
      </div>
    </div>
  </section>
}