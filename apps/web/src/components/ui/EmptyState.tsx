import type { ReactNode } from 'react'

export type EmptyStateProps = {
  icon?: ReactNode
  title: string
  description?: ReactNode
  action?: ReactNode
  compact?: boolean
  className?: string
}

/**
 * Shared centered empty-state primitive for panels, lists, and search results.
 */
export default function EmptyState({ icon, title, description, action, compact = false, className = '' }: EmptyStateProps) {
  const classes = ['ui-empty', compact ? 'is-compact' : '', className].filter(Boolean).join(' ')
  return <div className={classes}>
    {icon && <div className="ui-empty-icon" aria-hidden="true">{icon}</div>}
    <b className="ui-empty-title">{title}</b>
    {description && <span className="ui-empty-desc">{description}</span>}
    {action && <div className="ui-empty-action">{action}</div>}
  </div>
}
