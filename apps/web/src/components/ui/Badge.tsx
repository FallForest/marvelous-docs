import type { HTMLAttributes } from 'react'

export type BadgeTone = 'neutral' | 'accent' | 'success' | 'warning' | 'danger'
export type BadgeSize = 'sm' | 'md'

export type BadgeProps = HTMLAttributes<HTMLSpanElement> & {
  tone?: BadgeTone
  size?: BadgeSize
}

/**
 * Shared status/count/shortcut pill primitive.
 */
export default function Badge({ tone = 'neutral', size = 'sm', className = '', children, ...rest }: BadgeProps) {
  const classes = ['ui-badge', `ui-badge--${tone}`, `ui-badge--${size}`, className].filter(Boolean).join(' ')
  return <span className={classes} {...rest}>{children}</span>
}
