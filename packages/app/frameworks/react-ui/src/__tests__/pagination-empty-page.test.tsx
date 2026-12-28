// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { IconData, IconSet } from '@molecule/app-icons'
import { setIconSet } from '@molecule/app-icons'
import { createEchoClassMap, setClassMap } from '@molecule/app-ui'

import { Pagination } from '../components/Pagination.js'

const stubIcon: IconData = { paths: [{ d: 'M0 0' }], viewBox: '0 0 16 16' }
const iconSet: IconSet = {
  'chevron-left': stubIcon,
  'chevron-right': stubIcon,
  'chevrons-left': stubIcon,
  'chevrons-right': stubIcon,
  'ellipsis-horizontal': stubIcon,
}

beforeEach(() => {
  setClassMap(createEchoClassMap())
  setIconSet(iconSet)
})

afterEach(cleanup)

describe('Pagination empty page 2+ recovery', () => {
  it('enables Previous/First to escape page 2 when totalPages is 0 and disables Next/Last', () => {
    const onChange = vi.fn()
    render(<Pagination page={2} totalPages={0} onChange={onChange} showFirstLast />)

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
    render(<Pagination page={3} totalPages={1} onChange={onChange} showFirstLast />)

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
    render(<Pagination page={1} totalPages={0} onChange={onChange} showFirstLast />)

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
