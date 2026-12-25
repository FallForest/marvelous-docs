import { forwardRef } from 'react'
import type { ButtonHTMLAttributes, ReactNode } from 'react'

export type ButtonVariant = 'primary' | 'secondary' | 'ghost' | 'danger'
export type ButtonSize = 'sm' | 'md' | 'lg'

export type ButtonProps = ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: ButtonVariant
  size?: ButtonSize
  active?: boolean
  icon?: ReactNode
}

/**
 * Shared action button primitive.
 *
 * Keeps control heights, padding, focus ring, press feedback, and theme paint
 * consistent across pages, toolbars, and panels without duplicating button CSS.
 */
const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button(
  { variant = 'secondary', size = 'md', active = false, icon, className = '', type = 'button', children, ...rest },
  ref,
) {
  const classes = [
    'ui-btn',
    `ui-btn--${variant}`,
    `ui-btn--${size}`,
    active ? 'is-active' : '',
    className,
  ].filter(Boolean).join(' ')
  return <button ref={ref} type={type} className={classes} {...rest}>
    {icon}
    {children}
  </button>
})

export default Button
