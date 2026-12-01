// @vitest-environment jsdom
/** Browser controls register with the native form, including its reset and fieldset semantics. */
import { cleanup, fireEvent, render } from '@testing-library/react'
import { createRef, useState } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { createSimpleI18nProvider, setProvider } from '@molecule/app-i18n'
import { setIconSet } from '@molecule/app-icons'
import { iconSet } from '@molecule/app-icons-molecule'
import { type FormAreaHandle, setClassMap } from '@molecule/app-ui'
import { classMap } from '@molecule/app-ui-tailwind'

import { Fieldset } from '../elements/Fieldset.js'
import { Pressable } from '../elements/Pressable.js'
import {
  Button,
  Checkbox,
  FormArea,
  FormField,
  Input,
  Modal,
  Select,
  Switch,
  Tabs,
  Textarea,
} from '../index.web.js'

vi.mock('react-native', () => import('react-native-web'))

beforeEach(() => {
  setProvider(createSimpleI18nProvider())
  setClassMap(classMap)
  setIconSet(iconSet)
})
afterEach(cleanup)

it('associates labels, validation and both descriptions on the browser fields', () => {
  const view = render(
    <>
      <p id="external">Policy</p>
      <FormField label="Name" error="Name required">
        <Input aria-describedby="external" hint="Full name" />
      </FormField>
      <Textarea
        label="Notes"
        error="Missing notes"
        aria-invalid={false}
        aria-describedby="external"
      />
      <Select
        label="Plan"
        options={[]}
        error="Choose a plan"
        aria-invalid={false}
        aria-describedby="external"
      />
    </>,
  )
  for (const [label, expected] of [
    ['Name', ['Policy', 'Name required', 'Full name']],
    ['Notes', ['Policy', 'Missing notes']],
    ['Plan', ['Policy', 'Choose a plan']],
  ] as const) {
    const field = view.getByLabelText(label)
    expect(field.getAttribute('aria-invalid')).toBe('true')
    expect(
      field
        .getAttribute('aria-describedby')
        ?.split(/\s+/)
        .map((id) => document.getElementById(id)?.textContent),
    ).toEqual(expected)
  }
})

it('disables a loading button and exposes its busy state and default type', () => {
  const action = vi.fn()
  const view = render(
    <Button loading onClick={action}>
      Save
    </Button>,
  )
  const button = view.getByRole('button', { name: 'Save' })
  expect(button.getAttribute('type')).toBe('button')
  expect(button.getAttribute('aria-busy')).toBe('true')
  expect(button).toHaveProperty('disabled', true)
  fireEvent.click(button)
  expect(action).not.toHaveBeenCalled()
})

it('exposes an enabled tab with numeric zero as its linked panel', () => {
  const view = render(
    <Tabs
      items={[
        { value: 'off', label: 'Off', disabled: true },
        { value: 'on', label: 'On', content: 0 },
      ]}
    />,
  )
  const tab = view.getByRole('tab', { name: 'On' })
  expect(tab.tabIndex).toBe(0)
  expect(tab.getAttribute('aria-selected')).toBe('true')
  const panel = view.getByRole('tabpanel', { name: 'On' })
  expect(tab.getAttribute('aria-controls')).toBe(panel.id)
  expect(panel.textContent).toBe('0')
})

it('resolves labels and hints within each form when both reuse a field name', () => {
  const bare = render(
    <>
      <label htmlFor="contact">Other email</label>
      <Input name="contact" />
    </>,
  )
  expect(bare.getByLabelText('Other email').id).toBe('contact')
  const view = render(
    <>
      {['Shipping', 'Billing'].map((label) => (
        <form key={label}>
          <FormField name="email" label={`${label} input`} hint={label}>
            <Input name="email" />
          </FormField>
          <Textarea name="email" label={`${label} notes`} hint={label} />
          <Select name="email" label={`${label} plan`} hint={label} options={[]} />
        </form>
      ))}
    </>,
  )
  const ids = new Set<string>()
  for (const label of ['Shipping', 'Billing']) {
    for (const suffix of ['input', 'notes', 'plan']) {
      const field = view.getByLabelText(`${label} ${suffix}`)
      expect(ids.has(field.id)).toBe(false)
      ids.add(field.id)
      expect(document.getElementById(field.getAttribute('aria-describedby')!)?.textContent).toBe(
        label,
      )
    }
  }
})

it('closes the named browser dialog on Escape and restores the opener', () => {
  function Screen() {
    const [open, setOpen] = useState(false)
    return (
      <>
        <button onClick={() => setOpen(true)}>Edit</button>
        <Modal open={open} title="Edit name" onClose={() => setOpen(false)}>
          Name
        </Modal>
      </>
    )
  }
  const view = render(<Screen />)
  const opener = view.getByRole('button', { name: 'Edit' })
  opener.focus()
  fireEvent.click(opener)
  const surface = document.querySelector('[aria-modal=true]')!
  const animation = surface.parentElement!.parentElement!
  // React DOM listens for the WebKit event in jsdom, which exposes WebkitAnimation but no AnimationEvent.
  const finishAnimation = () =>
    fireEvent(
      animation,
      new Event('AnimationEvent' in window ? 'animationend' : 'webkitAnimationEnd', {
        bubbles: true,
      }),
    )
  finishAnimation()
  const dialog = view.getByRole('dialog', { name: 'Edit name' })
  expect(dialog.contains(document.activeElement)).toBe(true)
  fireEvent.keyUp(document, { key: 'Escape' })
  finishAnimation()
  expect(view.queryByRole('dialog')).toBeNull()
  expect(document.activeElement).toBe(opener)
})

it('includes the checked fields alongside named text controls in the native form', () => {
  const form = createRef<FormAreaHandle>()
  const onSubmit = vi.fn()
  const view = render(
    <FormArea as="form" ref={form} onSubmit={onSubmit}>
      <Checkbox label="Consent" name="consent" checked value="yes" />
      <Switch label="Sync" name="sync" checked value="enabled" />
      <Fieldset as="fieldset" disabled>
        <Checkbox label="Hidden consent" name="hidden" checked />
        <Switch label="Hidden sync" name="hiddenSync" checked />
      </Fieldset>
      <Textarea label="Notes" name="notes" defaultValue="Hello" />
      <Select label="Plan" name="plan" value="pro" options={[{ value: 'pro', label: 'Pro' }]} />
    </FormArea>,
  )
  form.current?.requestSubmit()
  expect(onSubmit).toHaveBeenCalledExactlyOnceWith(expect.anything(), [
    ['consent', 'yes'],
    ['sync', 'enabled'],
    ['notes', 'Hello'],
    ['plan', 'pro'],
  ])
  expect(view.getByRole('switch', { name: 'Hidden sync' })).toHaveProperty('disabled', true)
})

it('focuses an invalid field and resets an uncontrolled checkbox to its initial value', () => {
  const form = createRef<FormAreaHandle>()
  const onSubmit = vi.fn()
  const { getByRole, getByLabelText } = render(
    <FormArea as="form" ref={form} onSubmit={onSubmit}>
      <Checkbox label="Consent" name="consent" required />
      <Pressable as="button" type="reset">
        Reset
      </Pressable>
    </FormArea>,
  )
  const consent = getByLabelText('Consent')
  form.current?.requestSubmit()
  expect(onSubmit).not.toHaveBeenCalled()
  expect(document.activeElement).toBe(consent)
  fireEvent.click(consent)
  form.current?.requestSubmit()
  expect(onSubmit).toHaveBeenCalledExactlyOnceWith(expect.anything(), [['consent', 'on']])
  fireEvent.click(getByRole('button', { name: 'Reset' }))
  expect(consent).toHaveProperty('checked', false)
  form.current?.requestSubmit()
  expect(onSubmit).toHaveBeenCalledTimes(1)
})

it('focuses the visible switch when its form value is required', () => {
  const form = createRef<FormAreaHandle>()
  const onSubmit = vi.fn()
  const { getByRole } = render(
    <FormArea as="form" ref={form} onSubmit={onSubmit}>
      <Switch label="Sync" name="sync" required />
    </FormArea>,
  )
  form.current?.requestSubmit()
  expect(onSubmit).not.toHaveBeenCalled()
  expect(document.activeElement).toBe(getByRole('switch'))
})
