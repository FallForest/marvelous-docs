import { useEffect, useRef, useState } from 'react'
import { Dialog } from '../ui/Dialog'
import { normalizeHttpHref, safeHttpHref } from '../../lib/editor/link-editing'
import type { LinkPrompt } from '../../lib/editor/link-editing'

export default function LinkDialog({ prompt, onSave, onClose }: {
  prompt: LinkPrompt; onSave: (href: string | null, text?: string) => void; onClose: () => void
}) {
  const [label, setLabel] = useState(prompt.text ?? '')
  const [value, setValue] = useState(prompt.href || '')
  const [error, setError] = useState('')
  const input = useRef<HTMLInputElement | null>(null)
  useEffect(() => {
    const timer = window.setTimeout(() => { input.current?.focus(); input.current?.select() }, 30)
    return () => window.clearTimeout(timer)
  }, [])
  const existingHref = prompt.href ? safeHttpHref(prompt.href) : null
  const submit = () => {
    const normalized = normalizeHttpHref(value)
    if (!normalized) { setError('请输入有效的 http 或 https 链接'); return }
    onSave(normalized, label)
  }
  return <Dialog title={prompt.href ? '编辑链接' : '添加链接'} description="支持直接输入域名或完整网址；移除链接后文字仍会保留。" confirmLabel={prompt.href ? '保存链接' : '添加链接'} onConfirm={submit} onClose={onClose}>
    <label className="dialog-field">
      <span>链接地址</span>
      <input
        ref={input}
        placeholder="https://example.com"
        value={value}
        onChange={(event) => { setValue(event.target.value); setError('') }}
        onKeyDown={(event) => { if (event.key === 'Enter') { event.preventDefault(); submit() } }}
        aria-invalid={Boolean(error)}
        aria-describedby={error ? 'link-error' : undefined}
      />
    </label>
    <label className="dialog-field">
      <span>显示文字</span>
      <input
        placeholder="留空则使用链接地址"
        value={label}
        onChange={(event) => setLabel(event.target.value)}
        onKeyDown={(event) => { if (event.key === 'Enter') { event.preventDefault(); submit() } }}
      />
    </label>
    {error && <p className="dialog-error" id="link-error" role="alert">{error}</p>}
    {prompt.href && <div className="modal-actions">
      {existingHref && <a className="secondary-btn" href={existingHref} target="_blank" rel="noopener noreferrer">打开当前链接</a>}
      <button type="button" className="secondary-btn" onClick={() => onSave(null)}>移除链接</button>
    </div>}
  </Dialog>
}
