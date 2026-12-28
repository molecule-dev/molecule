// @vitest-environment jsdom
import { fireEvent, within } from '@testing-library/dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { type App, createApp, h, type VNodeChild } from 'vue'

import { createSimpleI18nProvider, setProvider } from '@molecule/app-i18n'
import type { IconData, IconSet } from '@molecule/app-icons'
import { setIconSet } from '@molecule/app-icons'
import { createEchoClassMap, setClassMap } from '@molecule/app-ui'

import { Pagination } from '../components/Pagination.js'

setProvider(createSimpleI18nProvider())

const stubIcon: IconData = { paths: [{ d: 'M0 0' }], viewBox: '0 0 16 16' }
const iconSet: IconSet = {
  'chevron-left': stubIcon,
  'chevron-right': stubIcon,
  'chevrons-left': stubIcon,
  'chevrons-right': stubIcon,
  'ellipsis-horizontal': stubIcon,
}

const apps: App[] = []
const hosts: HTMLElement[] = []

beforeEach(() => {
  setClassMap(createEchoClassMap())
  setIconSet(iconSet)
})

afterEach(() => {
  for (const app of apps.splice(0)) app.unmount()
  for (const host of hosts.splice(0)) host.remove()
  document.body.innerHTML = ''
})

function mount(render: () => VNodeChild): void {
  const host = document.createElement('div')
  document.body.appendChild(host)
  hosts.push(host)
  const app = createApp({ render })
  apps.push(app)
  app.mount(host)
}

describe('Pagination empty page 2+ recovery', () => {
  it('enables Previous/First to escape page 2 when totalPages is 0 and disables Next/Last', () => {
    const onChange = vi.fn()
    mount(() => h(Pagination, { page: 2, totalPages: 0, onChange, showFirstLast: true }))
    const view = within(document.body)

    const prev = view.getByRole('button', { name: 'Go to previous page' }) as HTMLButtonElement
    const first = view.getByRole('button', { name: 'Go to first page' }) as HTMLButtonElement
    const next = view.getByRole('button', { name: 'Go to next page' }) as HTMLButtonElement
    const last = view.getByRole('button', { name: 'Go to last page' }) as HTMLButtonElement

    expect(prev.disabled).toBe(false)
    expect(first.disabled).toBe(false)
    expect(next.disabled).toBe(true)
    expect(last.disabled).toBe(true)

    fireEvent.click(prev)
    expect(onChange).toHaveBeenCalledExactlyOnceWith(1)

    onChange.mockClear()
    fireEvent.click(first)
    expect(onChange).toHaveBeenCalledExactlyOnceWith(1)

    onChange.mockClear()
    fireEvent.click(next)
    fireEvent.click(last)
    expect(onChange).not.toHaveBeenCalled()
  })

  it('escapes page 3 directly to page 1 when totalPages is 1 and disables Next/Last', () => {
    const onChange = vi.fn()
    mount(() => h(Pagination, { page: 3, totalPages: 1, onChange, showFirstLast: true }))
    const view = within(document.body)

    const prev = view.getByRole('button', { name: 'Go to previous page' }) as HTMLButtonElement
    const first = view.getByRole('button', { name: 'Go to first page' }) as HTMLButtonElement
    const next = view.getByRole('button', { name: 'Go to next page' }) as HTMLButtonElement
    const last = view.getByRole('button', { name: 'Go to last page' }) as HTMLButtonElement

    expect(prev.disabled).toBe(false)
    expect(first.disabled).toBe(false)
    expect(next.disabled).toBe(true)
    expect(last.disabled).toBe(true)

    fireEvent.click(prev)
    expect(onChange).toHaveBeenCalledExactlyOnceWith(1)

    onChange.mockClear()
    fireEvent.click(first)
    expect(onChange).toHaveBeenCalledExactlyOnceWith(1)
  })

  it('disables both Previous and Next on page 1 when totalPages is 0', () => {
    const onChange = vi.fn()
    mount(() => h(Pagination, { page: 1, totalPages: 0, onChange, showFirstLast: true }))
    const view = within(document.body)

    expect(
      (view.getByRole('button', { name: 'Go to previous page' }) as HTMLButtonElement).disabled,
    ).toBe(true)
    expect(
      (view.getByRole('button', { name: 'Go to first page' }) as HTMLButtonElement).disabled,
    ).toBe(true)
    expect(
      (view.getByRole('button', { name: 'Go to next page' }) as HTMLButtonElement).disabled,
    ).toBe(true)
    expect(
      (view.getByRole('button', { name: 'Go to last page' }) as HTMLButtonElement).disabled,
    ).toBe(true)
  })
})
