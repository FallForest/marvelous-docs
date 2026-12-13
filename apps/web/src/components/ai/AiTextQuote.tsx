import { X } from 'lucide-react'

type Props = {
  text: string
  label: string
  onRemove?: () => void
  onJump?: () => void
  hint?: string
  ariaLabel?: string
  removeLabel?: string
}

/** Plain-text quote surface shared by staged and persisted assistant quotes. */
export default function AiTextQuote({ text, label, onRemove, onJump, hint, ariaLabel, removeLabel = '移除引用' }: Props) {
  return <div className="ai-document-quote ai-text-quote" role="group" aria-label={ariaLabel ?? label}>
    <div className="ai-document-quote-body">
      <small className="ai-document-quote-label">{label}</small>
      {onJump
        ? <button type="button" className="ai-text-quote-jump" onClick={onJump} title="定位原回复" aria-label="定位原回复">{text}</button>
        : <span className="ai-document-quote-text">{text}</span>}
      {hint && <small className="ai-text-quote-hint">{hint}</small>}
    </div>
    {onRemove && <button type="button" className="ai-document-quote-remove" aria-label={removeLabel} title={removeLabel} onClick={onRemove}><X size={14} /></button>}
  </div>
}
