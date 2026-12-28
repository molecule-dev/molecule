// @vitest-environment jsdom
import { fireEvent, within } from '@testing-library/dom'
import type { JSX } from 'solid-js'
import { render } from 'solid-js/web'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { createEchoClassMap, setClassMap } from '@molecule/app-ui'

import { Button } from '../components/Button.jsx'
import { Form } from '../components/Form.jsx'

const disposers: Array<() => void> = []

beforeEach(() => {
  setClassMap(createEchoClassMap())
})

afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose()
  document.body.innerHTML = ''
})

function mount(view: () => JSX.Element): HTMLElement {
  const container = document.createElement('div')
  document.body.appendChild(container)
  disposers.push(render(view, container))
  return container
}

describe('Form multi-submitter support', () => {
  it('includes the clicked submit button in FormData and passes meta.submitter to onFormSubmit', async () => {
    const onFormSubmit = vi.fn()
    mount(() => (
      <Form onFormSubmit={onFormSubmit}>
        <input name="title" value="My Post" />
        <Button type="submit" name="intent" value="draft">
          Save Draft
        </Button>
        <Button type="submit" name="intent" value="publish">
          Publish
        </Button>
      </Form>
    ))
    const view = within(document.body)

    view.getByRole('button', { name: 'Save Draft' }).click()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(onFormSubmit).toHaveBeenNthCalledWith(
      1,
      { title: 'My Post', intent: 'draft' },
      { submitter: { name: 'intent', value: 'draft' } },
    )

    view.getByRole('button', { name: 'Publish' }).click()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(onFormSubmit).toHaveBeenNthCalledWith(
      2,
      { title: 'My Post', intent: 'publish' },
      { submitter: { name: 'intent', value: 'publish' } },
    )
  })

  it('omits meta when the form is submitted without a submitter', async () => {
    const onFormSubmit = vi.fn()
    const container = mount(() => (
      <Form onFormSubmit={onFormSubmit}>
        <input name="title" value="Direct Submit" />
        <Button type="submit" name="intent" value="publish">
          Publish
        </Button>
      </Form>
    ))

    fireEvent.submit(container.querySelector('form')!)
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(onFormSubmit).toHaveBeenCalledExactlyOnceWith({ title: 'Direct Submit' })
  })
})
