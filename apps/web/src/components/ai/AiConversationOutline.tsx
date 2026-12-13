import { useEffect, useId, useRef, useState } from 'react';
import type { FocusEvent, KeyboardEvent } from 'react';
import { List as ListIcon } from 'lucide-react';

import type { AiOutlineEntry } from '../../lib/ai/conversation-outline';
import '../../styles/ai-conversation-outline.css';

export interface AiConversationOutlineProps {
  entries: readonly AiOutlineEntry[];
  onJump: (messageIndex: number) => void;
}

const HOVER_CLOSE_DELAY_MS = 180;

function supportsFineHover(): boolean {
  return typeof window !== 'undefined'
    && typeof window.matchMedia === 'function'
    && window.matchMedia('(hover: hover) and (pointer: fine)').matches;
}

export default function AiConversationOutline({
  entries,
  onJump,
}: AiConversationOutlineProps) {
  const [open, setOpen] = useState(false);
  const listId = useId();
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const closeTimerRef = useRef<number | null>(null);

  const clearCloseTimer = () => {
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  };

  useEffect(() => () => clearCloseTimer(), []);

  useEffect(() => {
    if (!open) return;

    const handlePointerDown = (event: PointerEvent) => {
      const root = rootRef.current;
      if (!root) return;
      if (event.target instanceof Node && root.contains(event.target)) return;
      setOpen(false);
    };

    document.addEventListener('pointerdown', handlePointerDown, true);
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown, true);
    };
  }, [open]);

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!open || event.key !== 'Escape') return;

    event.preventDefault();
    event.stopPropagation();
    setOpen(false);
    triggerRef.current?.focus({ preventScroll: true });
  };

  const handleBlur = (event: FocusEvent<HTMLDivElement>) => {
    if (!open) return;

    const next = event.relatedTarget;
    if (!(next instanceof Node)) return;
    if (event.currentTarget.contains(next)) return;

    setOpen(false);
  };

  if (entries.length === 0) return null;

  const tickCount = Math.min(entries.length, 6);

  return (
    <div
      className="ai-outline"
      ref={rootRef}
      onKeyDown={handleKeyDown}
      onBlur={handleBlur}
      onMouseEnter={() => {
        if (!supportsFineHover()) return;
        clearCloseTimer();
        setOpen(true);
      }}
      onMouseLeave={() => {
        if (!supportsFineHover()) return;
        clearCloseTimer();
        closeTimerRef.current = window.setTimeout(() => {
          setOpen(false);
          closeTimerRef.current = null;
        }, HOVER_CLOSE_DELAY_MS);
      }}
    >
      <button
        ref={triggerRef}
        type="button"
        className="ai-outline-toggle"
        title="对话目录"
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        onClick={() => {
          clearCloseTimer();
          setOpen((current) => !current);
        }}
      >
        <ListIcon aria-hidden="true" size={15} strokeWidth={1.8} />
        <span className="ai-outline-ticks" aria-hidden="true">
          {Array.from({ length: tickCount }, (_, i) => (
            <i key={i} />
          ))}
        </span>
        <span className="ai-outline-label">目录 · {entries.length}</span>
      </button>

      {open ? (
        <nav id={listId} className="ai-outline-list" aria-label="对话目录">
          <div className="ai-outline-list-head">对话目录 · {entries.length} 条</div>
          <ol>
            {entries.map((entry, index) => {
              const ordinal = index + 1;

              return (
                <li key={entry.messageIndex}>
                  <button
                    type="button"
                    className="ai-outline-entry"
                    aria-label={`第 ${ordinal} 条：${entry.label}`}
                    onClick={() => {
                      onJump(entry.messageIndex);
                      setOpen(false);
                    }}
                  >
                    <span className="ai-outline-entry-ordinal">
                      {String(ordinal).padStart(2, '0')}
                    </span>
                    <span className="ai-outline-entry-label">{entry.label}</span>
                  </button>
                </li>
              );
            })}
          </ol>
        </nav>
      ) : null}
    </div>
  );
}
