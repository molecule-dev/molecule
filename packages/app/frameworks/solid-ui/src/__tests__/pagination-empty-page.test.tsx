// @vitest-environment jsdom
import { fireEvent, within } from '@testing-library/dom'
import type { JSX } from 'solid-js'
import { render } from 'solid-js/web'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { IconData, IconSet } from '@molecule/app-icons'
import { setIconSet } from '@molecule/app-icons'
import { createEchoClassMap, setClassMap } from '@molecule/app-ui'

import { Pagination } from '../components/Pagination.jsx'

const stubIcon: IconData = { paths: [{ d: 'M0 0' }], viewBox: '0 0 16 16' }
const iconSet: IconSet = {
  'chevron-left': stubIcon,
  'chevron-right': stubIcon,
  'chevrons-left': stubIcon,
  'chevrons-right': stubIcon,
  'ellipsis-horizontal': stubIcon,
}

const disposers: Array<() => void> = []

beforeEach(() => {
  setClassMap(createEchoClassMap())
  setIconSet(iconSet)
})

afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose()
  document.body.innerHTML = ''
})

function mount(view: () => JSX.Element): void {
  const container = document.createElement('div')
  document.body.appendChild(container)
  disposers.push(render(view, container))
}

describe('Pagination empty page 2+ recovery', () => {
  it('enables Previous/First to escape page 2 when totalPages is 0 and disables Next/Last', () => {
    const onChange = vi.fn()
    mount(() => <Pagination page={2} totalPages={0} onChange={onChange} showFirstLast />)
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
    mount(() => <Pagination page={3} totalPages={1} onChange={onChange} showFirstLast />)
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
    mount(() => <Pagination page={1} totalPages={0} onChange={onChange} showFirstLast />)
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
