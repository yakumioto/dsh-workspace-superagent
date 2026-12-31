/**
 * Sidebar row icon: a shield with a check mark.
 */

import { createElement as h } from 'react'

/** The props the sidebar row passes to its icon. */
export interface NavIconProps {
  size?: number | string
  active?: boolean
}

export function NavIcon(props: NavIconProps = {}) {
  const size = typeof props.size === 'number' ? props.size : 16
  return h('svg', {
    width: size, height: size, viewBox: '0 0 16 16', fill: 'none',
    'aria-hidden': 'true', style: { display: 'block' },
  },
  h('path', { d: 'M8 1.6 2.8 4v4.4c0 2.6 2 4.4 5.2 6 3.2-1.6 5.2-3.4 5.2-6V4L8 1.6Z', stroke: 'currentColor', strokeWidth: 1.2, strokeLinejoin: 'round' }),
  h('path', { d: 'M5.4 8.1 7.2 9.8l3.4-3.7', stroke: 'currentColor', strokeWidth: 1.2, strokeLinecap: 'round', strokeLinejoin: 'round' }))
}
