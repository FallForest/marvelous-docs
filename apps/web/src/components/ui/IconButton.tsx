import { forwardRef } from 'react'
import type { ButtonHTMLAttributes } from 'react'

export type IconButtonSize = 'sm' | 'md' | 'lg'
export type IconButtonVariant = 'ghost' | 'subtle' | 'danger'

export type IconButtonProps = Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'aria-label'> & {
  /** Required accessible name; also used as tooltip fallback when `title` is omitted. */
  label: string
  size?: IconButtonSize
  variant?: IconButtonVariant
  active?: boolean
}

/**
 * Shared square icon-only button primitive.
 *
 * Enforces an accessible label and consistent hit-box sizing across TopBar,
 * SidePanel, and AI headers while remaining compatible with `.icon-btn`.
 */
const IconButton = forwardRef<HTMLButtonElement, IconButtonProps>(function IconButton(
  { label, title, size = 'md', variant = 'ghost', active = false, className = '', type = 'button', children, ...rest },
  ref,
) {
  const classes = [
    'icon-btn',
    'ui-icon-btn',
    `ui-icon-btn--${variant}`,
    `ui-icon-btn--${size}`,
    active ? 'is-active' : '',
    className,
  ].filter(Boolean).join(' ')
  return <button ref={ref} type={type} className={classes} aria-label={label} title={title ?? label} {...rest}>
    {children}
  </button>
})

export default IconButton
