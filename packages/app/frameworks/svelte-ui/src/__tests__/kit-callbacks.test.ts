// @vitest-environment jsdom
/** Verifies the portable callbacks alongside the genuine web events. */
import '@molecule/app-framework-conformance/ui/setup'
import { expect, expectTypeOf, it } from 'vitest'

import { createSvelteAdapter } from '@molecule/app-framework-conformance/adapters/svelte'
import * as AppSvelte from '@molecule/app-svelte'

import * as SvelteUI from '../index.js'

const adapter = createSvelteAdapter({ exports: SvelteUI, binding: AppSvelte })

it('types accordion changes and the native control events', () => {
  expectTypeOf<Parameters<NonNullable<SvelteUI.AccordionProps['onChange']>>[0]>().toEqualTypeOf<
    string | string[]
  >()
  expectTypeOf<
    Parameters<NonNullable<SvelteUI.InputProps['onClear']>>[0]
  >().toEqualTypeOf<MouseEvent>()
  expectTypeOf<
    Parameters<NonNullable<SvelteUI.CheckboxProps['onChange']>>[0]['currentTarget']
  >().toMatchTypeOf<HTMLInputElement>()
})

it.each([
  { name: 'Input', selector: 'input' },
  { name: 'Textarea', selector: 'textarea' },
  { name: 'Select', selector: 'select' },
])('$name delivers text alongside a genuine web change event', async ({ name, selector }) => {
  const { calls } = await adapter.run(name, {
    name: 'text change',
    props: {
      label: 'Name',
      value: 'previous',
      ...(name === 'Select' && {
        options: [
          { value: 'previous', label: 'Previous' },
          { value: 'typed', label: 'Typed' },
        ],
      }),
    },
    callbacks: ['onChange', 'onValueChange'],
    callbackResults: {
      onChange: { effects: ['preventDefault'], read: ['currentTarget', 'target.value'] },
    },
    interactions: [{ type: 'input', selector, value: 'typed' }],
  })

  expect(calls).toEqual([
    {
      name: 'onChange',
      args: [{ event: name === 'Select' ? 'change' : 'input', target: selector }],
    },
    {
      name: 'onChange read',
      args: [{ currentTarget: `[node ${selector}]`, 'target.value': 'typed' }],
    },
    { name: 'onValueChange', args: ['typed'] },
  ])
})

it('delivers an empty value and the web click when clearing Input', async () => {
  const { calls } = await adapter.run('Input', {
    name: 'clear',
    props: { label: 'Name', value: 'typed', clearable: true },
    callbacks: ['onChange', 'onClear', 'onValueChange'],
    interactions: [{ type: 'click', selector: 'button[aria-label="Clear"]' }],
  })

  expect(calls).toEqual([
    { name: 'onClear', args: [{ event: 'click', target: 'button' }] },
    { name: 'onValueChange', args: [''] },
  ])
})

it.each([
  { name: 'Checkbox', selector: 'input[type=checkbox]', event: 'click' },
  { name: 'Switch', selector: 'button[role=switch]', event: 'change' },
])('$name delivers checked state alongside the web event', async ({ name, selector, event }) => {
  const { calls } = await adapter.run(name, {
    name: 'toggle',
    props: { label: 'Notify', checked: false },
    callbacks: ['onChange', 'onCheckedChange'],
    callbackResults: { onChange: { effects: ['stopPropagation'], read: ['currentTarget'] } },
    interactions: [{ type: 'click', selector }],
  })

  expect(calls).toEqual([
    { name: 'onChange', args: [{ event, target: 'input' }] },
    { name: 'onChange read', args: [{ currentTarget: '[node input]' }] },
    { name: 'onCheckedChange', args: [true] },
  ])
})
