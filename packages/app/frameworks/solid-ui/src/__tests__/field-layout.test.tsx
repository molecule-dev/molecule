// @vitest-environment jsdom
/**
 * The Solid closed form controls use the shared field layout, and caller-owned props stay on the
 * native control. These titles mirror the React suite so the framework-conformance gate checks
 * the same behavioral contract in every kit.
 *
 * @module
 */

import '@molecule/app-framework-conformance/ui/setup'
import { screen } from '@testing-library/dom'
import { createSignal, type JSX } from 'solid-js'
import { render } from 'solid-js/web'
import { afterEach, describe, expect, it } from 'vitest'

import { fieldLayout, getClassMap } from '@molecule/app-ui'

import {
  Button,
  FloatingInput,
  FormField,
  Input,
  type InputProps,
  Select,
  Tabs,
  Textarea,
} from '../index.js'

/** A DOM element's classes as a sorted list, so token order never decides a comparison. */
const classesOf = (element: Element | null): string[] =>
  (element?.getAttribute('class') ?? '').split(/\s+/).filter(Boolean).sort()
const sorted = (classes: string): string[] => classes.split(/\s+/).filter(Boolean).sort()

const disposers: Array<() => void> = []

/** Mounts Solid JSX in a fresh host and records its disposer. */
function mount(view: () => JSX.Element): HTMLElement {
  const host = document.createElement('div')
  document.body.appendChild(host)
  disposers.push(render(view, host))
  return host
}

afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose()
  document.body.innerHTML = ''
})

describe('accessible control state', () => {
  it('follows changes to a mounted child’s id and descriptions', async () => {
    const [id, setId] = createSignal('original')
    const [help, setHelp] = createSignal('first-help')
    const host = mount(() => (
      <FormField label="Name" hint="Format">
        <input id={id()} aria-describedby={help()} />
      </FormField>
    ))
    const control = host.querySelector('input')!
    setId('next')
    setHelp('next-help')
    await Promise.resolve()
    expect(host.querySelector('label')?.htmlFor).toBe('next')
    expect(host.querySelector('label')?.control).toBe(control)
    expect(control.getAttribute('aria-describedby')?.split(' ')).toEqual([
      'next-help',
      host.querySelector('p')?.id,
    ])
  })

  it('keeps bare named inputs addressable by an external label', () => {
    const host = mount(() => (
      <div>
        <label for="email">Email</label>
        <Input name="email" />
      </div>
    ))
    expect(host.querySelector('label')?.control).toBe(host.querySelector('input'))
  })

  it('associates repeated names and nested field errors with their own controls', () => {
    const host = mount(() => (
      <div>
        {['First', 'Second'].map((label) => (
          <form>
            <FormField name="email" label={label} error={'Outer ' + label}>
              <Input name="email" error={'Inner ' + label} />
            </FormField>
            <Textarea name="notes" label={label} />
            <Select name="plan" label={label} options={[]} />
          </form>
        ))}
      </div>
    ))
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
    const host = mount(() => (
      <div>
        <Input {...field} />
        <Textarea {...field} />
        <Select {...field} options={[]} />
      </div>
    ))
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
    const host = mount(() => <Button loading aria-busy={false} />)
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
    const host = mount(() => <Tabs items={items} />)
    const tab = host.querySelector('[role="tablist"] [aria-selected="true"]')!
    const panel = host.querySelector('[role="tabpanel"]')!
    expect(tab.textContent).toBe('Count')
    expect(tab.getAttribute('tabindex')).toBe('0')
    expect(panel.textContent).toBe('0')
    expect(panel.getAttribute('aria-labelledby')).toBe(tab.id)
    expect(tab.getAttribute('aria-controls')).toBe(panel.id)
  })

  it('restores a child’s invalid state and uses each new control’s descriptions', () => {
    const [error, setError] = createSignal<string | undefined>('Required')
    const [replace, setReplace] = createSignal(false)
    const host = mount(() => (
      <FormField error={error()} hint="Field help" label="Details">
        {replace() ? (
          <textarea aria-describedby="second" />
        ) : (
          <input aria-invalid="grammar" aria-describedby="first" />
        )}
      </FormField>
    ))
    expect(host.querySelector('input')?.getAttribute('aria-invalid')).toBe('true')
    setError(undefined)
    expect(host.querySelector('input')?.getAttribute('aria-invalid')).toBe('grammar')
    setReplace(true)
    const control = host.querySelector('textarea')!
    expect(control.getAttribute('aria-describedby')?.split(' ')).toEqual([
      'second',
      host.querySelector('p')?.id,
    ])
    expect(host.querySelector('label')?.control).toBe(control)
  })
})

describe('closed form controls lay their wrappers out with the shared field layout', () => {
  it.each([
    ['Input', Input],
    ['Textarea', Textarea],
    [
      'Select',
      (
        props: Pick<
          InputProps,
          'name' | 'error' | 'hint' | 'aria-invalid' | 'aria-describedby' | 'id'
        >,
      ) => <Select {...props} options={[]} />,
    ],
  ] as const)(
    '%s keeps both field messages and external descriptions associated after rerenders',
    (_, control) => {
      const Control = control
      const [error, setError] = createSignal<string | undefined>('From the wrapper')
      mount(() => (
        <>
          <span id="external">Policy</span>
          <FormField label="Account" error={error()} hint="From the wrapper">
            <Control
              name="account"
              error={error() && 'From the control'}
              hint="Control hint"
              aria-describedby="external"
              aria-invalid={false}
            />
          </FormField>
        </>
      ))
      function descriptions(): Array<string | null | undefined> | undefined {
        const field = screen.getByLabelText('Account')
        return field
          .getAttribute('aria-describedby')
          ?.split(' ')
          .map((id) => document.getElementById(id)?.textContent)
      }
      expect(descriptions()).toEqual(['Policy', 'From the control', 'From the wrapper'])
      expect(screen.getByLabelText('Account').getAttribute('aria-invalid')).toBe('true')
      setError(undefined)
      expect(descriptions()).toEqual(['Policy', 'Control hint', 'From the wrapper'])
      expect(screen.getByLabelText('Account').getAttribute('aria-invalid')).toBe('false')
    },
  )

  it('associates labels with their own controls when a form name is repeated', () => {
    mount(() => (
      <>
        <Input name="contact" label="First contact" />
        <Input name="contact" label="Second contact" />
      </>
    ))
    expect(screen.getByLabelText('First contact')).not.toBe(screen.getByLabelText('Second contact'))
  })

  it('lets an external label address a bare named field', () => {
    mount(() => (
      <>
        <label for="account">Account</label>
        <Input name="account" />
      </>
    ))
    expect(screen.getByLabelText('Account').id).toBe('account')
  })

  it('associates repeated field names through a fragment and layout wrapper', () => {
    mount(() => (
      <>
        {['First', 'Second'].map((label) => (
          <FormField name="item" label={label} error={label + ' required'}>
            <>
              <div>
                <input name="item" />
              </div>
            </>
          </FormField>
        ))}
      </>
    ))
    for (const label of ['First', 'Second']) {
      const field = screen.getByRole('textbox', { name: label })
      expect(field.getAttribute('aria-invalid')).toBe('true')
      expect(
        document.getElementById(field.getAttribute('aria-describedby') ?? '')?.textContent,
      ).toBe(label + ' required')
    }
  })

  it('Input: the outer wrapper takes root and the control row takes inner', () => {
    const host = mount(() => <Input label="Email" testId="email" />)
    const field = fieldLayout(getClassMap())
    const input = host.querySelector('[data-testid="email"]') as HTMLInputElement
    const row = input.parentElement as HTMLElement
    const root = row.parentElement as HTMLElement

    expect(classesOf(root)).toEqual(sorted(field.root))
    expect(classesOf(row)).toEqual(sorted(field.inner))
  })

  it('Select: the outer wrapper takes root and the control row takes inner', () => {
    const host = mount(() => (
      <Select label="Plan" options={[{ value: 'free', label: 'Free' }]} testId="plan" />
    ))
    const field = fieldLayout(getClassMap())
    const select = host.querySelector('[data-testid="plan"]') as HTMLSelectElement
    const row = select.parentElement as HTMLElement
    const root = row.parentElement as HTMLElement

    expect(classesOf(root)).toEqual(sorted(field.root))
    expect(classesOf(row)).toEqual(sorted(field.inner))
  })

  it('Textarea: the outer wrapper takes root and the control row takes inner', () => {
    const host = mount(() => <Textarea label="Notes" testId="notes" />)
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
    const host = mount(() => (
      <>
        <Input label="Email" labelPosition="outside" testId="email-out" />
        <Select
          label="Plan"
          labelPosition="outside"
          options={[{ value: 'free', label: 'Free' }]}
          testId="plan-out"
        />
        <Textarea label="Notes" labelPosition="outside" testId="notes-out" />
      </>
    ))
    for (const id of ['email-out', 'plan-out', 'notes-out']) {
      const control = host.querySelector(`[data-testid="${id}"]`) as HTMLElement
      const row = control.parentElement as HTMLElement
      const root = row.parentElement as HTMLElement
      expect(root.firstElementChild?.tagName).toBe('LABEL')
      expect(row.querySelector('label')).toBeNull()
    }
  })

  it('the class, style and test id of the caller stay on the control, never on a wrapper', () => {
    const host = mount(() => (
      <Input label="Email" className="caller-class" style={{ marginTop: '4px' }} testId="email" />
    ))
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
    const host = mount(() => (
      <FormField label="Name">
        <span>content</span>
      </FormField>
    ))
    const root = host.firstElementChild as HTMLElement
    const cm = getClassMap()

    expect(classesOf(root)).toContain(sorted(cm.inputWrapper)[0])
    expect(classesOf(root)).not.toContain('formFieldWrapper')
  })

  it('FloatingInput keeps its single wrapper: its label is positioned, not stacked', () => {
    const host = mount(() => <FloatingInput placeholder="Search" />)
    const input = host.querySelector('input') as HTMLInputElement
    const wrapper = input.parentElement as HTMLElement
    const cm = getClassMap()

    expect(classesOf(wrapper)).toEqual(sorted(cm.floatingInputWrapper))
    expect(classesOf(wrapper)).not.toContain('formFieldWrapper')
  })
})
