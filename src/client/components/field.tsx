/**
 * One labelled form field and the plain input/select/switch builders the panels use inside it.
 */

import { createElement as h, type ReactNode } from 'react'
import { Switch } from '@deepseek-ai/dsh-client-ui-primitives'

import type { Option, OptionGroup } from '../form.ts'

/**
 * True when an option is a named group rather than one entry. The check is the
 * array test the renderer always used, so an entry that carries an `options`
 * key without a list is still rendered as one option.
 */
const isGroup = (item: Option): item is OptionGroup => Array.isArray((item as OptionGroup).options)

/** The props `Field` wraps one control with. */
export interface FieldProps {
  id: string
  label: ReactNode
  hint?: ReactNode
  children?: ReactNode
  wide?: boolean
  error?: ReactNode
  credential?: ReactNode
}

export function Field({ id, label, hint, children, wide, error, credential }: FieldProps) {
  return h('div', { className: wide ? 'wsa-field wsa-field-wide' : 'wsa-field' },
    h('div', { className: 'wsa-fieldhead' },
      h('label', { className: 'wsa-label', htmlFor: id }, label),
      credential === undefined ? null : credential,
    ),
    children,
    hint ? h('p', { className: 'wsa-hint' }, hint) : null,
    error ? h('p', { className: 'wsa-error', role: 'alert' }, error) : null,
  )
}

/** The extra props one text input takes. */
export interface TextInputOptions {
  invalid?: boolean
  placeholder?: string
  type?: string
}

export function textInput(id: string, value: string, onChange: (next: string) => void, { invalid, placeholder, type }: TextInputOptions = {}) {
  return h('input', {
    id,
    className: 'wsa-input',
    type: type ?? 'text',
    value,
    placeholder,
    'aria-invalid': invalid ? 'true' : undefined,
    onChange: (event: { currentTarget: { value: string } }) => onChange(event.currentTarget.value),
  })
}

/** The extra props one textarea takes. */
export interface TextareaOptions {
  placeholder?: string
  rows?: number
  ariaLabel?: string
}

export function textareaInput(id: string, value: string, onChange: (next: string) => void, { placeholder, rows, ariaLabel }: TextareaOptions = {}) {
  return h('textarea', {
    id,
    className: 'wsa-input wsa-textarea',
    value,
    rows: rows ?? 4,
    placeholder,
    'aria-label': ariaLabel,
    onChange: (event: { currentTarget: { value: string } }) => onChange(event.currentTarget.value),
  })
}

export function selectInput(id: string, value: string, options: Option[], onChange: (next: string) => void) {
  const option = (item: Option) => isGroup(item)
    ? h('optgroup', { key: item.key ?? item.label, label: item.label }, item.options.map(entry => h('option', { key: entry.value, value: entry.value }, entry.label)))
    : h('option', { key: item.value, value: item.value }, item.label)
  return h('select', {
    id,
    className: 'wsa-select',
    value,
    onChange: (event: { currentTarget: { value: string } }) => onChange(event.currentTarget.value),
  }, options.map(option))
}

export function switchRow(id: string, checked: boolean, onChange: (next: boolean) => void, label: string) {
  return h('div', { className: 'wsa-check', id },
    h('span', null, label),
    h(Switch, { checked, onChange, label }),
  )
}
