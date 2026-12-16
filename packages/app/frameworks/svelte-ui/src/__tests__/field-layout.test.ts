// @vitest-environment jsdom
/**
 * The Svelte closed form controls use the shared field layout, and caller-owned props stay on the
 * native control. These titles mirror the React suite so the framework-conformance gate checks
 * the same behavioral contract in every kit.
 *
 * @module
 */

import '@molecule/app-framework-conformance/ui/setup'
import { screen } from '@testing-library/dom'
import {
  type Component,
  createRawSnippet,
  flushSync,
  mount as mountComponent,
  unmount,
} from 'svelte'
import { createClassComponent } from 'svelte/legacy'
import { afterEach, describe, expect, it } from 'vitest'

import { fieldLayout, getClassMap } from '@molecule/app-ui'

import { FloatingInput, FormField, Input, Select, Textarea } from '../index.js'
import FieldDescriptionsHost from './FieldDescriptionsHost.svelte'
import RepeatedFragmentFieldHost from './RepeatedFragmentFieldHost.svelte'

/** A DOM element's classes as a sorted list, so token order never decides a comparison. */
const classesOf = (element: Element | null): string[] =>
  (element?.getAttribute('class') ?? '').split(/\s+/).filter(Boolean).sort()
const sorted = (classes: string): string[] => classes.split(/\s+/).filter(Boolean).sort()

const instances: Array<ReturnType<typeof mountComponent>> = []
const hosts: HTMLElement[] = []

/** Mounts a component in a fresh host and flushes its effects. */
function show<Props extends Record<string, unknown>>(
  component: Component<Props>,
  props: Props,
): HTMLElement {
  const host = document.createElement('div')
  document.body.appendChild(host)
  hosts.push(host)
  instances.push(mountComponent(component, { target: host, props }))
  flushSync()
  return host
}

afterEach(() => {
  for (const instance of instances.splice(0)) unmount(instance)
  for (const host of hosts.splice(0)) host.remove()
  document.body.innerHTML = ''
})

describe('closed form controls lay their wrappers out with the shared field layout', () => {
  it.each(['Input', 'Textarea', 'Select'] as const)(
    '%s keeps both field messages and external descriptions associated after rerenders',
    (control) => {
      const target = document.createElement('div')
      document.body.appendChild(target)
      hosts.push(target)
      const view = createClassComponent({
        component: FieldDescriptionsHost,
        target,
        props: { control, error: 'From the wrapper' },
      })
      try {
        const descriptions = (): Array<string | null | undefined> | undefined =>
          screen
            .getByLabelText('Account')
            .getAttribute('aria-describedby')
            ?.split(' ')
            .map((id) => document.getElementById(id)?.textContent)

        expect(descriptions()).toEqual(['Policy', 'From the wrapper', 'From the control'])
        expect(screen.getByLabelText('Account').getAttribute('aria-invalid')).toBe('true')
        flushSync(() => view.$set({ error: undefined }))
        expect(descriptions()).toEqual(['Policy', 'From the wrapper', 'Control hint'])
        expect(screen.getByLabelText('Account').getAttribute('aria-invalid')).toBe('false')
      } finally {
        view.$destroy()
      }
    },
  )

  it('associates labels with their own controls when a form name is repeated', () => {
    show(Input, { name: 'contact', label: 'First contact' })
    show(Input, { name: 'contact', label: 'Second contact' })
    expect(screen.getByLabelText('First contact')).not.toBe(screen.getByLabelText('Second contact'))
  })

  it('lets an external label address a bare named field', () => {
    const host = document.createElement('div')
    document.body.appendChild(host)
    hosts.push(host)
    const label = document.createElement('label')
    label.htmlFor = 'account'
    label.textContent = 'Account'
    host.appendChild(label)
    instances.push(mountComponent(Input, { target: host, props: { name: 'account' } }))
    flushSync()
    expect(screen.getByLabelText('Account').id).toBe('account')
  })

  it('associates repeated field names through a fragment and layout wrapper', () => {
    show(RepeatedFragmentFieldHost, {})
    for (const label of ['First', 'Second']) {
      const field = screen.getByRole('textbox', { name: label })
      expect(field.getAttribute('aria-invalid')).toBe('true')
      expect(
        document.getElementById(field.getAttribute('aria-describedby') ?? '')?.textContent,
      ).toBe(`${label} required`)
    }
  })

  it('Input: the outer wrapper takes root and the control row takes inner', () => {
    const host = show(Input, { label: 'Email', testId: 'email' })
    const field = fieldLayout(getClassMap())
    const input = host.querySelector('[data-testid="email"]') as HTMLInputElement
    const row = input.parentElement as HTMLElement
    const root = row.parentElement as HTMLElement

    expect(classesOf(root)).toEqual(sorted(field.root))
    expect(classesOf(row)).toEqual(sorted(field.inner))
  })

  it('Select: the outer wrapper takes root and the control row takes inner', () => {
    const host = show(Select, {
      label: 'Plan',
      options: [{ value: 'free', label: 'Free' }],
      testId: 'plan',
    })
    const field = fieldLayout(getClassMap())
    const select = host.querySelector('[data-testid="plan"]') as HTMLSelectElement
    const row = select.parentElement as HTMLElement
    const root = row.parentElement as HTMLElement

    expect(classesOf(root)).toEqual(sorted(field.root))
    expect(classesOf(row)).toEqual(sorted(field.inner))
  })

  it('Textarea: the outer wrapper takes root and the control row takes inner', () => {
    const host = show(Textarea, { label: 'Notes', testId: 'notes' })
    const field = fieldLayout(getClassMap())
    const textarea = host.querySelector('[data-testid="notes"]') as HTMLTextAreaElement
    const row = textarea.parentElement as HTMLElement
    const root = row.parentElement as HTMLElement

    expect(classesOf(root)).toEqual(sorted(field.root))
    expect(classesOf(row)).toEqual(sorted(field.inner))
    expect(row.children).toHaveLength(2)
    expect(row.lastElementChild?.tagName).toBe('LABEL')
  })

  it('Input, Select, and Textarea place the label in root when labelPosition is outside', () => {
    const inputHost = show(Input, {
      label: 'Email',
      labelPosition: 'outside',
      testId: 'email-out',
    })
    const selectHost = show(Select, {
      label: 'Plan',
      labelPosition: 'outside',
      options: [{ value: 'free', label: 'Free' }],
      testId: 'plan-out',
    })
    const textareaHost = show(Textarea, {
      label: 'Notes',
      labelPosition: 'outside',
      testId: 'notes-out',
    })
    for (const [host, id] of [
      [inputHost, 'email-out'],
      [selectHost, 'plan-out'],
      [textareaHost, 'notes-out'],
    ] as const) {
      const control = host.querySelector(`[data-testid="${id}"]`) as HTMLElement
      const row = control.parentElement as HTMLElement
      const root = row.parentElement as HTMLElement
      expect(root.firstElementChild?.tagName).toBe('LABEL')
      expect(row.querySelector('label')).toBeNull()
    }
  })

  it('the class, style and test id of the caller stay on the control, never on a wrapper', () => {
    const host = show(Input, {
      label: 'Email',
      className: 'caller-class',
      style: { marginTop: '4px' },
      testId: 'email',
    })
    const input = host.querySelector('[data-testid="email"]') as HTMLInputElement
    const row = input.parentElement as HTMLElement
    const root = row.parentElement as HTMLElement

    expect(input.classList.contains('caller-class')).toBe(true)
    expect(row.classList.contains('caller-class')).toBe(false)
    expect(root.classList.contains('caller-class')).toBe(false)
    expect(input.style.marginTop).toBe('4px')
    expect(row.getAttribute('style')).toBeNull()
    expect(root.getAttribute('style')).toBeNull()
  })
})

describe('wrappers that are not closed controls keep their own token', () => {
  it('FormField keeps the plain input wrapper, which takes arbitrary children', () => {
    const children = createRawSnippet(() => ({ render: () => '<span>content</span>' }))
    const host = show(FormField, { label: 'Name', children })
    const root = host.firstElementChild as HTMLElement
    const cm = getClassMap()

    expect(classesOf(root)).toContain(sorted(cm.inputWrapper)[0])
    expect(classesOf(root)).not.toContain('formFieldWrapper')
  })

  it('FloatingInput keeps its single wrapper: its label is positioned, not stacked', () => {
    const host = show(FloatingInput, { placeholder: 'Search', testId: 'search' })
    const input = host.querySelector('input') as HTMLInputElement
    const wrapper = input.parentElement as HTMLElement
    const cm = getClassMap()

    expect(classesOf(wrapper)).toEqual(sorted(cm.floatingInputWrapper))
    expect(classesOf(wrapper)).not.toContain('formFieldWrapper')
  })
})
