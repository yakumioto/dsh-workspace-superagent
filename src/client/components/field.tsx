// @ts-nocheck
/**
 * One labelled form field and the plain input/select/switch builders the panels use inside it.
 */

import { createElement as h } from 'react'
import { Switch } from '@deepseek-ai/dsh-client-ui-primitives'

export function Field({ id, label, hint, children, wide, error, credential }) {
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

export function textInput(id, value, onChange, { invalid, placeholder, type } = {}) {
  return h('input', {
    id,
    className: 'wsa-input',
    type: type ?? 'text',
    value,
    placeholder,
    'aria-invalid': invalid ? 'true' : undefined,
    onChange: (event) => onChange(event.currentTarget.value),
  })
}

export function textareaInput(id, value, onChange, { placeholder, rows, ariaLabel } = {}) {
  return h('textarea', {
    id,
    className: 'wsa-input wsa-textarea',
    value,
    rows: rows ?? 4,
    placeholder,
    'aria-label': ariaLabel,
    onChange: (event) => onChange(event.currentTarget.value),
  })
}

export function selectInput(id, value, options, onChange) {
  const option = item => h('option', { key: item.value, value: item.value }, item.label)
  return h('select', {
    id,
    className: 'wsa-select',
    value,
    onChange: (event) => onChange(event.currentTarget.value),
  }, options.map(item => (Array.isArray(item.options)
    ? h('optgroup', { key: item.key ?? item.label, label: item.label }, item.options.map(option))
    : option(item))))
}

export function switchRow(id, checked, onChange, label) {
  return h('div', { className: 'wsa-check', id },
    h('span', null, label),
    h(Switch, { checked, onChange, label }),
  )
}
