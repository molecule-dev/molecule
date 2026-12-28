// @vitest-environment jsdom
import { fireEvent, within } from '@testing-library/dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { type App, createApp, h, type VNodeChild } from 'vue'

import { createSimpleI18nProvider, setProvider } from '@molecule/app-i18n'
import { createEchoClassMap, setClassMap } from '@molecule/app-ui'

import { Button } from '../components/Button.js'
import { Form } from '../components/Form.js'

setProvider(createSimpleI18nProvider())

const apps: App[] = []
const hosts: HTMLElement[] = []

beforeEach(() => {
  setClassMap(createEchoClassMap())
})

afterEach(() => {
  for (const app of apps.splice(0)) app.unmount()
  for (const host of hosts.splice(0)) host.remove()
  document.body.innerHTML = ''
})

function mount(render: () => VNodeChild): HTMLElement {
  const host = document.createElement('div')
  document.body.appendChild(host)
  hosts.push(host)
  const app = createApp({ render })
  apps.push(app)
  app.mount(host)
  return host
}

describe('Form multi-submitter support', () => {
  it('includes the clicked submit button in FormData and passes meta.submitter to onFormSubmit', async () => {
    const onFormSubmit = vi.fn()
    mount(() =>
      h(Form, { onFormSubmit }, () => [
        h('input', { name: 'title', value: 'My Post' }),
        h(Button, { type: 'submit', name: 'intent', value: 'draft' }, () => 'Save Draft'),
        h(Button, { type: 'submit', name: 'intent', value: 'publish' }, () => 'Publish'),
      ]),
    )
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
    const host = mount(() =>
      h(Form, { onFormSubmit }, () => [
        h('input', { name: 'title', value: 'Direct Submit' }),
        h(Button, { type: 'submit', name: 'intent', value: 'publish' }, () => 'Publish'),
      ]),
    )

    fireEvent.submit(host.querySelector('form')!)
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(onFormSubmit).toHaveBeenCalledExactlyOnceWith({ title: 'Direct Submit' })
  })
})
