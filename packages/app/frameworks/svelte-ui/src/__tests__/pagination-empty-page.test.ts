// @vitest-environment jsdom
import { fireEvent, screen } from '@testing-library/dom'
import { flushSync, mount, unmount } from 'svelte'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { IconData, IconSet } from '@molecule/app-icons'
import { setIconSet } from '@molecule/app-icons'
import { createEchoClassMap, setClassMap } from '@molecule/app-ui'

import Pagination from '../components/Pagination.svelte'
import type { PaginationProps } from '../types.js'

const stubIcon: IconData = { paths: [{ d: 'M0 0' }], viewBox: '0 0 16 16' }
const iconSet: IconSet = {
  'chevron-left': stubIcon,
  'chevron-right': stubIcon,
  'chevrons-left': stubIcon,
  'chevrons-right': stubIcon,
  'ellipsis-horizontal': stubIcon,
}

const mounted: Array<ReturnType<typeof mount>> = []
const hosts: HTMLElement[] = []

beforeEach(() => {
  setClassMap(createEchoClassMap())
  setIconSet(iconSet)
})

afterEach(() => {
  for (const instance of mounted.splice(0)) unmount(instance)
  for (const host of hosts.splice(0)) host.remove()
  document.body.innerHTML = ''
})

function renderPagination(props: PaginationProps): void {
  const host = document.createElement('div')
  document.body.appendChild(host)
  hosts.push(host)
  mounted.push(mount(Pagination, { target: host, props }))
  flushSync()
}

describe('Pagination empty page 2+ recovery', () => {
  it('enables Previous/First to escape page 2 when totalPages is 0 and disables Next/Last', () => {
    const onChange = vi.fn()
    renderPagination({ page: 2, totalPages: 0, onChange, showFirstLast: true })

    const prev = screen.getByRole('button', { name: 'Go to previous page' }) as HTMLButtonElement
    const first = screen.getByRole('button', { name: 'Go to first page' }) as HTMLButtonElement
    const next = screen.getByRole('button', { name: 'Go to next page' }) as HTMLButtonElement
    const last = screen.getByRole('button', { name: 'Go to last page' }) as HTMLButtonElement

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
    renderPagination({ page: 3, totalPages: 1, onChange, showFirstLast: true })

    const prev = screen.getByRole('button', { name: 'Go to previous page' }) as HTMLButtonElement
    const first = screen.getByRole('button', { name: 'Go to first page' }) as HTMLButtonElement
    const next = screen.getByRole('button', { name: 'Go to next page' }) as HTMLButtonElement
    const last = screen.getByRole('button', { name: 'Go to last page' }) as HTMLButtonElement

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
    renderPagination({ page: 1, totalPages: 0, onChange, showFirstLast: true })

    expect(
      (screen.getByRole('button', { name: 'Go to previous page' }) as HTMLButtonElement).disabled,
    ).toBe(true)
    expect(
      (screen.getByRole('button', { name: 'Go to first page' }) as HTMLButtonElement).disabled,
    ).toBe(true)
    expect(
      (screen.getByRole('button', { name: 'Go to next page' }) as HTMLButtonElement).disabled,
    ).toBe(true)
    expect(
      (screen.getByRole('button', { name: 'Go to last page' }) as HTMLButtonElement).disabled,
    ).toBe(true)
  })
})
