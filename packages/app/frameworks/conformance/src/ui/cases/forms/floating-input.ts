/**
 * FloatingInput parity cases.
 *
 * @module
 */

import type { CaseA11y, UIComponentCases } from '../../spec.js'

/** The case gives no placeholder, which is the only label a FloatingInput draws. */
const NO_PLACEHOLDER: CaseA11y = {
  expect: ['label'],
  reason: 'The case gives no placeholder, which is the only label a FloatingInput draws',
}

/** FloatingInput: placeholder-as-label association, controlled and uncontrolled typing, types and passthrough. */
export const floatingInputCases: UIComponentCases = {
  component: 'FloatingInput',
  ref: {},
  declaredProps: { props: 'element' },
  cases: [
    { name: 'defaults', props: { placeholder: 'Email address' } },
    { name: 'align left', props: { placeholder: 'Email address', align: 'left' } },
    { name: 'align right', props: { placeholder: 'Email address', align: 'right' } },
    { name: 'no placeholder', a11y: NO_PLACEHOLDER, props: { name: 'anon' } },
    {
      name: 'defaultValue',
      props: { placeholder: 'Email address', defaultValue: 'ada@example.com' },
    },
    {
      name: 'controlled value restored after typing',
      props: { placeholder: 'Email address', value: 'locked@x.io' },
      callbacks: ['onChange'],
      interactions: [{ type: 'input', selector: 'input', value: 'attempt@x.io' }],
    },
    {
      name: 'uncontrolled typing updates value',
      props: { placeholder: 'Email address', defaultValue: 'seed' },
      callbacks: ['onChange'],
      interactions: [{ type: 'input', selector: 'input', value: 'typed more' }],
    },
    {
      name: 'value callback receives typed text before a controlled input is restored',
      props: { placeholder: 'Email address', value: 'locked@x.io' },
      callbacks: ['onChange', 'onValueChange'],
      interactions: [{ type: 'input', selector: 'input', value: 'attempt@x.io' }],
    },
    {
      name: 'value callback can be the only handler on an uncontrolled input',
      props: { placeholder: 'Email address', defaultValue: 'seed' },
      callbacks: ['onValueChange'],
      interactions: [{ type: 'input', selector: 'input', value: 'typed more' }],
    },
    { name: 'disabled', props: { placeholder: 'Email address', disabled: true } },
    { name: 'type email', props: { placeholder: 'Email address', type: 'email', name: 'email' } },
    {
      name: 'type password',
      props: { placeholder: 'Password', type: 'password', name: 'password' },
    },
    {
      name: 'explicit id associates the floating label',
      props: { id: 'floating-email', placeholder: 'Email address' },
    },
    {
      name: 'className and data-testid',
      props: { placeholder: 'Email address', className: 'parity-token', 'data-testid': 'floating' },
    },
    {
      name: 'readOnly and maxLength',
      props: {
        placeholder: 'Email address',
        readOnly: true,
        maxLength: 30,
        defaultValue: 'fixed@x.io',
      },
    },
    {
      name: 'focus and blur callbacks',
      props: { placeholder: 'Email address' },
      callbacks: ['onFocus', 'onBlur'],
      interactions: [
        { type: 'focus', selector: 'input' },
        { type: 'blur', selector: 'input' },
      ],
    },
    {
      name: 'focus handler gets the input as currentTarget',
      props: { placeholder: 'Email' },
      callbacks: ['onFocus'],
      callbackResults: { onFocus: { read: ['currentTarget'] } },
      interactions: [{ type: 'focus', selector: 'input' }],
    },
  ],
}
