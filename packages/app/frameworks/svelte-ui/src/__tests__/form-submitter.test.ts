// @vitest-environment jsdom
import { fireEvent, screen } from '@testing-library/dom'
import { type Component, createRawSnippet, flushSync, mount, unmount } from 'svelte'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { createEchoClassMap, setClassMap } from '@molecule/app-ui'

import Form from '../components/Form.svelte'

const mounted: Array<ReturnType<typeof mount>> = []
const hosts: HTMLElement[] = []

beforeEach(() => {
  setClassMap(createEchoClassMap())
})

afterEach(() => {
  for (const instance of mounted.splice(0)) unmount(instance)
  for (const host of hosts.splice(0)) host.remove()
  document.body.innerHTML = ''
})

function snippetOf(html: string) {
  return createRawSnippet(() => ({ render: () => html }))
}

function render<Props extends Record<string, unknown>, Exports extends Record<string, unknown>>(
  component: Component<Props, Exports>,
  props: Props,
): HTMLElement {
  const host = document.createElement('div')
  document.body.appendChild(host)
  hosts.push(host)
  mounted.push(mount(component, { target: host, props }))
  flushSync()
  return host
}

describe('Form multi-submitter support', () => {
  it('includes the clicked submit button in FormData and passes meta.submitter to onFormSubmit', async () => {
    const onFormSubmit = vi.fn()
    render(Form, {
      onFormSubmit,
      children: snippetOf(
        '<div><input name="title" value="My Post" /><button type="submit" name="intent" value="draft">Save Draft</button><button type="submit" name="intent" value="publish">Publish</button></div>',
      ),
    })

    screen.getByRole('button', { name: 'Save Draft' }).click()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(onFormSubmit).toHaveBeenNthCalledWith(
      1,
      { title: 'My Post', intent: 'draft' },
      { submitter: { name: 'intent', value: 'draft' } },
    )

    screen.getByRole('button', { name: 'Publish' }).click()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(onFormSubmit).toHaveBeenNthCalledWith(
      2,
      { title: 'My Post', intent: 'publish' },
      { submitter: { name: 'intent', value: 'publish' } },
    )
  })

  it('omits meta when the form is submitted without a submitter', async () => {
    const onFormSubmit = vi.fn()
    const host = render(Form, {
      onFormSubmit,
      children: snippetOf(
        '<div><input name="title" value="Direct Submit" /><button type="submit" name="intent" value="publish">Publish</button></div>',
      ),
    })

    fireEvent.submit(host.querySelector('form')!)
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(onFormSubmit).toHaveBeenCalledExactlyOnceWith({ title: 'Direct Submit' })
  })
})
