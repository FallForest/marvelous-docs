import { useMemo } from 'react'
import { diffHistoryDocuments, diffHistoryText } from '../../lib/history'
import type { TextChange } from '../../lib/history'
import type { DocJson } from '../../lib/types'

export type VersionedContent = {
  title?: string
  content?: DocJson
}

type DocumentVersionChangesProps = {
  baseline: VersionedContent
  revision: VersionedContent
  showUnchanged: boolean
  onShowUnchangedChange: (show: boolean) => void
  subject?: string
  noChangesLabel?: string
  removedTextLabel?: string
  addedTextLabel?: string
}

function ChangedText({ parts }: { parts: TextChange[] }) {
  return <>{parts.map((part, index) => part.kind === 'removed'
    ? <del key={index}>{part.text}</del>
    : part.kind === 'added'
      ? <ins key={index}>{part.text}</ins>
      : <span key={index}>{part.text}</span>)}</>
}

/** Renders the same structured text and formatting comparison for any saved editor revision. */
export default function DocumentVersionChanges({
  baseline,
  revision,
  showUnchanged,
  onShowUnchangedChange,
  subject = '文档',
  noChangesLabel = '内容与当前文档相同',
  removedTextLabel = '当前内容中将被移除的文字',
  addedTextLabel = '此版本中将被恢复的文字',
}: DocumentVersionChangesProps) {
  const changes = useMemo(
    () => diffHistoryDocuments(baseline.content, revision.content),
    [baseline.content, revision.content],
  )
  const changed = changes.filter(block => block.kind !== 'same')
  const titleChanged = baseline.title !== undefined && baseline.title !== revision.title

  return <>
    <div className="history-diff-summary">
      <b>{changed.length || titleChanged
        ? `${changed.length} 个内容块有变化${titleChanged ? ' · 标题已变化' : ''}`
        : noChangesLabel}</b>
      <p>
        <span className="history-legend-remove">删除</span> {removedTextLabel}{' '}
        <span className="history-legend-add">添加</span> {addedTextLabel}
      </p>
      <label>
        <input
          type="checkbox"
          checked={showUnchanged}
          onChange={event => onShowUnchangedChange(event.target.checked)}
        />
        显示未变化的内容块
      </label>
    </div>
    {titleChanged && <section className="history-diff-block history-diff-title">
      <div className="history-diff-label">{subject}标题</div>
      <div className="history-diff-text">
        <ChangedText parts={diffHistoryText(baseline.title || '', revision.title || '')} />
      </div>
    </section>}
    {(showUnchanged ? changes : changed).map((block, index) => <section
      key={index}
      className={'history-diff-block is-' + block.kind}
    >
      <div className="history-diff-label">
        <span>{block.kind === 'added' ? '添加'
          : block.kind === 'removed' ? '删除'
            : block.kind === 'same' ? '未变化' : '修改'}</span>
        <b>{block.before?.label !== block.after?.label && block.before && block.after
          ? `${block.before.label} → ${block.after.label}`
          : (block.after || block.before)?.label}</b>
        {block.structureChanged && <small>结构或格式变化</small>}
      </div>
      <div className={'history-diff-text' + ((block.after || block.before)?.type === 'codeBlock' ? ' is-code' : '')}>
        <ChangedText parts={block.text} />
        {!block.text.length && <em>空内容块</em>}
      </div>
      {block.structureChanged && block.before?.text === block.after?.text && <p className="history-structure-note">
        文字相同，块类型、格式或属性不同。可切换“原始版本”查看完整结构。
      </p>}
    </section>)}
  </>
}
