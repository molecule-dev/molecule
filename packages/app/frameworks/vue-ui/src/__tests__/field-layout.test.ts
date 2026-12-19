// @vitest-environment jsdom
/**
 * The Vue closed form controls use the shared field layout, and caller-owned props stay on the
 * native control. These titles mirror the React suite so the framework-conformance gate checks
 * the same behavioral contract in every kit.
 *
 * @module
 */

import '@molecule/app-framework-conformance/ui/setup'
import { screen } from '@testing-library/dom'
import { afterEach, describe, expect, it } from 'vitest'
import { type App, createApp, Fragment, h, nextTick, ref, type VNodeChild } from 'vue'

import { fieldLayout, getClassMap } from '@molecule/app-ui'

import { Button, FloatingInput, FormField, Input, Select, Tabs, Textarea } from '../index.js'

/** A DOM element's classes as a sorted list, so token order never decides a comparison. */
const classesOf = (element: Element | null): string[] =>
  (element?.getAttribute('class') ?? '').split(/\s+/).filter(Boolean).sort()
const sorted = (classes: string): string[] => classes.split(/\s+/).filter(Boolean).sort()

const apps: App[] = []

/** Mounts a render function in a fresh host and returns that host. */
function mount(render: () => VNodeChild): HTMLElement {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const app = createApp({ render })
  apps.push(app)
  app.mount(host)
  return host
}

afterEach(() => {
  for (const app of apps.splice(0)) app.unmount()
  document.body.innerHTML = ''
})

describe('accessible control state', () => {
  it('associates the label and error with a native control inside a layout element', () => {
    const host = mount(() =>
      h(FormField, { label: 'Email', error: 'Required' }, () =>
        h('div', [h('input', { id: 'address' })]),
      ),
    )
    const field = host.querySelector('input')!
    expect(host.querySelector('label')?.control).toBe(field)
    expect(field.getAttribute('aria-invalid')).toBe('true')
    expect(document.getElementById(field.getAttribute('aria-describedby') ?? '')?.textContent).toBe(
      'Required',
    )
  })
  it('keeps bare named inputs addressable by an external label', () => {
    const host = mount(() =>
      h('div', [h('label', { for: 'email' }, 'Email'), h(Input, { name: 'email' })]),
    )
    expect(host.querySelector('label')?.control).toBe(host.querySelector('input'))
  })

  it('associates repeated names and nested field errors with their own controls', () => {
    const host = mount(() =>
      h(
        'div',
        ['First', 'Second'].map((label) =>
          h('form', [
            h(
              FormField,
              { name: 'email', label, error: 'Outer ' + label },
              {
                default: () => h(Input, { name: 'email', error: 'Inner ' + label }),
              },
            ),
            h(Textarea, { name: 'notes', label }),
            h(Select, { name: 'plan', label, options: [] }),
          ]),
        ),
      ),
    )
    const ids = [...host.querySelectorAll('[id]')].map((element) => element.id)
    expect(new Set(ids).size).toBe(ids.length)
    for (const form of host.querySelectorAll('form')) {
      const field = form.querySelector('input')!
      const label = form.querySelector('label')!
      expect(label.control).toBe(field)
      expect(field.name).toBe('email')
      const descriptions = field
        .getAttribute('aria-describedby')!
        .split(' ')
        .map((id) => document.getElementById(id)?.textContent)
      expect(descriptions.sort()).toEqual([
        'Inner ' + label.textContent,
        'Outer ' + label.textContent,
      ])
      for (const label of form.querySelectorAll('label'))
        expect(form.contains(label.control)).toBe(true)
    }
  })
  it('links every control to its label, external help and current error', () => {
    const field = {
      label: 'Name',
      error: 'Required',
      'aria-invalid': false,
      'aria-describedby': 'help help',
    }
    const host = mount(() =>
      h('div', [h(Input, field), h(Textarea, field), h(Select, { ...field, options: [] })]),
    )
    for (const control of host.querySelectorAll('input, textarea, select')) {
      const label = host.querySelector('label[for="' + control.id + '"]')
      expect(label?.textContent).toBe('Name')
      expect(control.getAttribute('aria-invalid')).toBe('true')
      const ids = control.getAttribute('aria-describedby')?.split(' ')
      expect(ids).toEqual(['help', control.id + '-error'])
      expect(document.getElementById(control.id + '-error')?.textContent).toBe('Required')
    }
  })
  it('announces loading even when a caller supplied aria-busy=false', () => {
    const host = mount(() => h(Button, { loading: true, 'aria-busy': false }))
    const button = host.querySelector('button')!
    expect(button.type).toBe('button')
    expect(button.disabled).toBe(true)
    expect(button.getAttribute('aria-busy')).toBe('true')
  })
  it('selects the first enabled tab and exposes numeric zero as panel content', () => {
    const items = [
      { value: 'disabled', label: 'Disabled', disabled: true },
      { value: 'zero', label: 'Count', content: 0 },
    ]
    const host = mount(() => h(Tabs, { items }))
    const tab = host.querySelector('[role="tablist"] [aria-selected="true"]')!
    const panel = host.querySelector('[role="tabpanel"]')!
    expect(tab.textContent).toBe('Count')
    expect(tab.getAttribute('tabindex')).toBe('0')
    expect(panel.textContent).toBe('0')
    expect(panel.getAttribute('aria-labelledby')).toBe(tab.id)
    expect(tab.getAttribute('aria-controls')).toBe(panel.id)
  })

  it('keeps label and description references current when the select id changes', async () => {
    const id = ref('first')
    const host = mount(() =>
      h(Select, { id: id.value, label: 'Plan', error: 'Required', options: [] }),
    )
    id.value = 'second'
    await nextTick()
    const control = host.querySelector('select')!
    expect(control.id).toBe('second')
    expect(host.querySelector('label')?.control).toBe(control)
    expect(document.getElementById(control.getAttribute('aria-describedby')!)?.textContent).toBe(
      'Required',
    )
  })
})

describe('closed form controls lay their wrappers out with the shared field layout', () => {
  it.each([
    ['Input', (props: Record<string, unknown>) => h(Input, props)],
    ['Textarea', (props: Record<string, unknown>) => h(Textarea, props)],
    ['Select', (props: Record<string, unknown>) => h(Select, { ...props, options: [] })],
  ] as const)(
    '%s keeps both field messages and external descriptions associated after rerenders',
    async (_, renderControl) => {
      const error = ref<string | undefined>('From the wrapper')
      mount(() =>
        h(Fragment, [
          h('span', { id: 'external' }, 'Policy'),
          h(FormField, { label: 'Account', error: error.value, hint: 'From the wrapper' }, () =>
            renderControl({
              name: 'account',
              error: error.value && 'From the control',
              hint: 'Control hint',
              'aria-describedby': 'external',
              'aria-invalid': false,
            }),
          ),
        ]),
      )
      const descriptions = (): (string | null | undefined)[] | undefined => {
        const field = screen.getByLabelText('Account')
        return field
          .getAttribute('aria-describedby')
          ?.split(' ')
          .map((id) => document.getElementById(id)?.textContent)
      }
      expect(descriptions()).toEqual(['Policy', 'From the wrapper', 'From the control'])
      expect(screen.getByLabelText('Account').getAttribute('aria-invalid')).toBe('true')
      error.value = undefined
      await nextTick()
      expect(descriptions()).toEqual(['Policy', 'From the wrapper', 'Control hint'])
      expect(screen.getByLabelText('Account').getAttribute('aria-invalid')).toBe('false')
    },
  )

  it('associates labels with their own controls when a form name is repeated', () => {
    mount(() =>
      h(Fragment, [
        h(Input, { name: 'contact', label: 'First contact' }),
        h(Input, { name: 'contact', label: 'Second contact' }),
      ]),
    )
    expect(screen.getByLabelText('First contact')).not.toBe(screen.getByLabelText('Second contact'))
  })

  it('lets an external label address a bare named field', () => {
    mount(() =>
      h(Fragment, [h('label', { for: 'account' }, 'Account'), h(Input, { name: 'account' })]),
    )
    expect(screen.getByLabelText('Account').id).toBe('account')
  })

  it('associates repeated field names through a fragment and layout wrapper', () => {
    mount(() =>
      h(
        Fragment,
        ['First', 'Second'].map((label) =>
          h(FormField, { key: label, name: 'item', label, error: `${label} required` }, () =>
            h(Fragment, [h('div', [h('input', { name: 'item' })])]),
          ),
        ),
      ),
    )
    for (const label of ['First', 'Second']) {
      const field = screen.getByRole('textbox', { name: label })
      expect(field.getAttribute('aria-invalid')).toBe('true')
      expect(
        document.getElementById(field.getAttribute('aria-describedby') ?? '')?.textContent,
      ).toBe(`${label} required`)
    }
  })

  it('Input: the outer wrapper takes root and the control row takes inner', () => {
    const host = mount(() => h(Input, { label: 'Email', testId: 'email' }))
    const field = fieldLayout(getClassMap())
    const input = host.querySelector('[data-testid="email"]') as HTMLInputElement
    const row = input.parentElement as HTMLElement
    const root = row.parentElement as HTMLElement

    expect(classesOf(root)).toEqual(sorted(field.root))
    expect(classesOf(row)).toEqual(sorted(field.inner))
  })

  it('Select: the outer wrapper takes root and the control row takes inner', () => {
    const host = mount(() =>
      h(Select, {
        label: 'Plan',
        options: [{ value: 'free', label: 'Free' }],
        testId: 'plan',
      }),
    )
    const field = fieldLayout(getClassMap())
    const select = host.querySelector('[data-testid="plan"]') as HTMLSelectElement
    const row = select.parentElement as HTMLElement
    const root = row.parentElement as HTMLElement

    expect(classesOf(root)).toEqual(sorted(field.root))
    expect(classesOf(row)).toEqual(sorted(field.inner))
  })

  it('keeps symmetric padding without inputPadRight/Left and centers the inside label when Select uses align="center"', () => {
    const host = mount(() =>
      h(Select, {
        id: 'plan-centered',
        label: 'Plan',
        align: 'center',
        options: [{ value: 'free', label: 'Free' }],
        value: 'free',
      }),
    )
    const cm = getClassMap()
    const selectEl = host.querySelector('select')!
    const labelEl = host.querySelector('label')!
    expect(classesOf(selectEl)).not.toContain(cm.inputPadLeft)
    expect(classesOf(selectEl)).not.toContain(cm.inputPadRight)
    expect(classesOf(labelEl)).not.toContain(cm.inputPadLeft)
    expect(classesOf(labelEl)).not.toContain(cm.inputPadRight)
    for (const token of sorted(cm.textCenter)) expect(classesOf(labelEl)).toContain(token)
  })

  it('aligns the inside label right when Select uses align="right"', () => {
    const host = mount(() =>
      h(Select, {
        id: 'plan-right',
        label: 'Plan',
        align: 'right',
        options: [{ value: 'free', label: 'Free' }],
        value: 'free',
      }),
    )
    const cm = getClassMap()
    const labelEl = host.querySelector('label')!
    for (const token of sorted(cm.textRight)) expect(classesOf(labelEl)).toContain(token)
  })

  it('Textarea: the outer wrapper takes root and the control row takes inner', () => {
    const host = mount(() => h(Textarea, { label: 'Notes', testId: 'notes' }))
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
    const host = mount(() =>
      h(Fragment, [
        h(Input, { label: 'Email', labelPosition: 'outside', testId: 'email-out' }),
        h(Select, {
          label: 'Plan',
          labelPosition: 'outside',
          options: [{ value: 'free', label: 'Free' }],
          testId: 'plan-out',
        }),
        h(Textarea, { label: 'Notes', labelPosition: 'outside', testId: 'notes-out' }),
      ]),
    )
    for (const id of ['email-out', 'plan-out', 'notes-out']) {
      const control = host.querySelector(`[data-testid="${id}"]`) as HTMLElement
      const row = control.parentElement as HTMLElement
      const root = row.parentElement as HTMLElement
      expect(root.firstElementChild?.tagName).toBe('LABEL')
      expect(row.querySelector('label')).toBeNull()
    }
  })

  it('the class, style and test id of the caller stay on the control, never on a wrapper', () => {
    const host = mount(() =>
      h(Input, {
        label: 'Email',
        className: 'caller-class',
        style: { marginTop: '4px' },
        testId: 'email',
      }),
    )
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
    const host = mount(() =>
      h(FormField, { label: 'Name' }, { default: () => h('span', 'content') }),
    )
    const root = host.firstElementChild as HTMLElement
    const cm = getClassMap()

    for (const token of sorted(cm.inputWrapper)) expect(classesOf(root)).toContain(token)
    expect(classesOf(root)).not.toContain('formFieldWrapper')
  })

  it('FloatingInput keeps its single wrapper: its label is positioned, not stacked', () => {
    const host = mount(() => h(FloatingInput, { placeholder: 'Search', testId: 'search' }))
    const input = host.querySelector('input') as HTMLInputElement
    const wrapper = input.parentElement as HTMLElement
    const cm = getClassMap()

    expect(classesOf(wrapper)).toEqual(sorted(cm.floatingInputWrapper))
    expect(classesOf(wrapper)).not.toContain('formFieldWrapper')
  })
})
