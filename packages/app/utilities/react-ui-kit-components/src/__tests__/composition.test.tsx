// @vitest-environment jsdom
import { fireEvent, render } from '@testing-library/react'
import { expect, it, vi } from 'vitest'

import { setIconSet } from '@molecule/app-icons'
import { createEchoClassMap, setClassMap } from '@molecule/app-ui'

import { createDomKit } from '../dom.js'

it('preserves the mounted tab and its original markup as custom content changes', () => {
  setClassMap(createEchoClassMap())
  const { Tabs } = createDomKit()
  const items = [{ value: 'files', label: 'Files', content: 'File list' }]
  const view = render(<Tabs items={items} className="file-browser" />)
  try {
    const original = view.container.innerHTML
    const panel = view.getByRole('tabpanel')
    view.rerender(
      <Tabs items={items} className="file-browser">
        <button type="button">Upload</button>
      </Tabs>,
    )
    const upload = view.getByRole('button', { name: 'Upload' })
    expect(panel.nextElementSibling).toBe(upload)
    expect(upload.parentElement?.classList.contains('file-browser')).toBe(true)
    view.rerender(<Tabs items={items} className="file-browser" />)
    expect(view.getByRole('tabpanel')).toBe(panel)
    expect(view.container.innerHTML).toBe(original)
  } finally {
    view.unmount()
  }
})

it('keeps symmetric padding without inputPadRight/Left and centers the inside label when Select uses align="center"', () => {
  setClassMap(createEchoClassMap())
  setIconSet({ 'chevron-down': { paths: [{ d: 'M6 9l6 6 6-6' }] } })
  const { Select } = createDomKit()
  const view = render(
    <Select
      id="plan"
      label="Plan"
      align="center"
      options={[{ value: 'free', label: 'Free' }]}
      value="free"
    />,
  )
  try {
    const selectEl = view.container.querySelector('select')
    const labelEl = view.container.querySelector('label')
    expect(selectEl?.className).not.toContain('inputPadLeft')
    expect(selectEl?.className).not.toContain('inputPadRight')
    expect(labelEl?.className).not.toContain('inputPadLeft')
    expect(labelEl?.className).not.toContain('inputPadRight')
    expect(labelEl?.className).toContain('textCenter')
  } finally {
    view.unmount()
  }
})

it('Pagination recovers from out-of-range empty pages (page 2 with totalPages 0, page 3 with totalPages 1)', () => {
  setClassMap(createEchoClassMap())
  const glyph = { paths: [{ d: 'M0 0' }], viewBox: '0 0 16 16' }
  setIconSet({
    'chevron-left': glyph,
    'chevron-right': glyph,
    'chevrons-left': glyph,
    'chevrons-right': glyph,
    'ellipsis-horizontal': glyph,
  })
  const { Pagination } = createDomKit()
  const onChange = vi.fn()
  const view = render(<Pagination page={2} totalPages={0} onChange={onChange} showFirstLast />)
  try {
    const prev = view.getByRole('button', { name: 'Go to previous page' }) as HTMLButtonElement
    const next = view.getByRole('button', { name: 'Go to next page' }) as HTMLButtonElement
    expect(prev.disabled).toBe(false)
    expect(next.disabled).toBe(true)
    fireEvent.click(prev)
    expect(onChange).toHaveBeenCalledExactlyOnceWith(1)

    onChange.mockClear()
    view.rerender(<Pagination page={3} totalPages={1} onChange={onChange} showFirstLast />)
    const prev3 = view.getByRole('button', { name: 'Go to previous page' }) as HTMLButtonElement
    const next3 = view.getByRole('button', { name: 'Go to next page' }) as HTMLButtonElement
    expect(prev3.disabled).toBe(false)
    expect(next3.disabled).toBe(true)
    fireEvent.click(prev3)
    expect(onChange).toHaveBeenCalledExactlyOnceWith(1)
  } finally {
    view.unmount()
  }
})

it('Pagination exposes exact default accessible labels, supports custom labels, and navigates multi-page collections', () => {
  setClassMap(createEchoClassMap())
  const glyph = { paths: [{ d: 'M0 0' }], viewBox: '0 0 16 16' }
  setIconSet({
    'chevron-left': glyph,
    'chevron-right': glyph,
    'chevrons-left': glyph,
    'chevrons-right': glyph,
    'ellipsis-horizontal': glyph,
  })
  const { Pagination } = createDomKit()
  const pagesVisited: number[] = []
  let currentPage = 1
  const setPage = (next: number) => {
    currentPage = next
    pagesVisited.push(next)
  }

  const view = render(
    <Pagination page={currentPage} totalPages={3} onChange={setPage} showFirstLast />,
  )
  try {
    // Exact default landmark & button accessible names (not "Next page" / "Previous page").
    expect(view.getByRole('navigation', { name: 'Pagination' })).toBeTruthy()
    expect(view.queryByRole('button', { name: 'Next page' })).toBeNull()
    expect(view.queryByRole('button', { name: 'Previous page' })).toBeNull()

    const prev1 = view.getByRole('button', { name: 'Go to previous page' }) as HTMLButtonElement
    const next1 = view.getByRole('button', { name: 'Go to next page' }) as HTMLButtonElement
    const page1 = view.getByRole('button', { name: 'Go to page 1' }) as HTMLButtonElement
    expect(prev1.disabled).toBe(true)
    expect(next1.disabled).toBe(false)
    expect(page1.getAttribute('aria-current')).toBe('page')

    // Navigate page 1 -> 2 -> 3 -> 2 -> 1 simulating useListRoute page transitions.
    fireEvent.click(next1)
    expect(currentPage).toBe(2)
    view.rerender(<Pagination page={currentPage} totalPages={3} onChange={setPage} showFirstLast />)
    expect(view.getByRole('button', { name: 'Go to page 2' }).getAttribute('aria-current')).toBe(
      'page',
    )
    fireEvent.click(view.getByRole('button', { name: 'Go to last page' }))
    expect(currentPage).toBe(3)
    view.rerender(<Pagination page={currentPage} totalPages={3} onChange={setPage} showFirstLast />)
    expect(
      (view.getByRole('button', { name: 'Go to next page' }) as HTMLButtonElement).disabled,
    ).toBe(true)
    fireEvent.click(view.getByRole('button', { name: 'Go to previous page' }))
    expect(currentPage).toBe(2)
    view.rerender(<Pagination page={currentPage} totalPages={3} onChange={setPage} showFirstLast />)
    fireEvent.click(view.getByRole('button', { name: 'Go to first page' }))
    expect(currentPage).toBe(1)
    expect(pagesVisited).toEqual([2, 3, 2, 1])

    // Custom labels prop overrides every accessible label cleanly.
    const onCustomChange = vi.fn()
    view.rerender(
      <Pagination
        page={2}
        totalPages={4}
        onChange={onCustomChange}
        showFirstLast
        labels={{
          nav: 'Invoice pages',
          first: 'First invoices page',
          previous: 'Previous invoices page',
          next: 'Next invoices page',
          last: 'Last invoices page',
          goToPage: (n) => `Invoice page ${n}`,
        }}
      />,
    )
    expect(view.getByRole('navigation', { name: 'Invoice pages' })).toBeTruthy()
    expect(view.getByRole('button', { name: 'First invoices page' })).toBeTruthy()
    expect(view.getByRole('button', { name: 'Previous invoices page' })).toBeTruthy()
    expect(view.getByRole('button', { name: 'Last invoices page' })).toBeTruthy()
    expect(view.getByRole('button', { name: 'Invoice page 2' }).getAttribute('aria-current')).toBe(
      'page',
    )
    fireEvent.click(view.getByRole('button', { name: 'Next invoices page' }))
    expect(onCustomChange).toHaveBeenCalledExactlyOnceWith(3)
  } finally {
    view.unmount()
  }
})
