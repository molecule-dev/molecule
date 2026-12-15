// @vitest-environment jsdom
/**
 * Unit tests for the Solid `PaginationBar` — a port of
 * `@molecule/app-pagination-bar-react/src/__tests__/pagination-bar.test.tsx`:
 * the same behavioral assertions, rendered with Solid in jsdom.
 *
 * @module
 */

import { render } from 'solid-js/web'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { PaginationBarProps } from '../types.js'

// Proxy ClassMap echoing each accessed member back as its token (e.g. `flex`),
// so tests can assert which cm.* class was applied without a real bond — the
// same mock the React package's own tests use.
// The kit's Input, Select and Textarea read `fieldLayout` from this module, so the actual module
// stays and only the ClassMap is replaced.
vi.mock('@molecule/app-ui', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getClassMap: () => {
    const handler: ProxyHandler<Record<string, unknown>> = {
      get(_t, prop) {
        if (prop === 'cn') {
          return (...cls: unknown[]) =>
            cls
              .flat(Infinity)
              .map((c) => (typeof c === 'function' ? c() : c))
              .filter((c) => typeof c === 'string' && c.length > 0)
              .join(' ')
        }
        const token = String(prop)
        return (..._args: unknown[]) => token
      },
    }
    return new Proxy({}, handler)
  },
}))

// The chevron the real Select renders; a bond-free icon so no icon set is
// required in a unit test.
vi.mock('@molecule/app-icons', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getIcon: () => ({ paths: [{ d: 'M0 0h1v1H0z' }], viewBox: '0 0 16 16' }),
}))

vi.mock('@molecule/app-solid', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useTranslation: () => ({
    t: (
      _key: string,
      values: Record<string, unknown> | undefined,
      opts?: { defaultValue?: string },
    ) => {
      let out = opts?.defaultValue ?? _key
      if (values)
        for (const [k, v] of Object.entries(values)) out = out.replace(`{{${k}}}`, String(v))
      return out
    },
  }),
}))

const { PaginationBar } = await import('../PaginationBar.jsx')

const disposers: Array<() => void> = []

afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose()
  document.body.innerHTML = ''
})

/** Render with Solid's browser renderer and dispose after the test. */
function mount(props: PaginationBarProps): HTMLElement {
  const container = document.createElement('div')
  document.body.appendChild(container)
  disposers.push(render(() => <PaginationBar {...props} />, container))
  return container
}

const base = {
  page: 1,
  totalPages: 3,
  pageSize: 20,
  total: 50,
  onPageChange: () => {},
}

describe('PaginationBar', () => {
  it('renders the "Showing X to Y of Z" summary', () => {
    const container = mount(base)
    expect(container.innerHTML).toContain('Showing 1 to 20 of 50 items')
  })

  it('renders prev/next buttons and one button per page when totalPages <= 5', () => {
    const container = mount(base)
    const markup = container.innerHTML
    expect(markup).toContain('aria-label="Previous page"')
    expect(markup).toContain('aria-label="Next page"')
    expect(markup).toContain('>1<')
    expect(markup).toContain('>2<')
    expect(markup).toContain('>3<')
  })

  it('marks the current page with aria-current', () => {
    const container = mount({ ...base, page: 2 })
    expect(container.innerHTML.match(/aria-current="page"/g) ?? []).toHaveLength(1)
  })

  it('disables Previous on the first page and Next on the last page', () => {
    const first = mount(base).innerHTML
    expect(first).toMatch(/<button[^>]*disabled[^>]*aria-label="Previous page"/)
    const last = mount({ ...base, page: 3 }).innerHTML
    expect(last).toMatch(/<button[^>]*disabled[^>]*aria-label="Next page"/)
  })

  it('renders ellipses for large page counts', () => {
    const container = mount({ ...base, page: 10, totalPages: 20 })
    expect(container.innerHTML).toContain('…')
  })

  it('renders the page-size selector only when pageSizeOptions + onPageSizeChange are supplied', () => {
    const withSel = mount({
      ...base,
      pageSizeOptions: [10, 20, 50],
      onPageSizeChange: () => {},
    })
    expect(withSel.querySelector('select')).not.toBeNull()
    const without = mount(base)
    expect(without.querySelector('select')).toBeNull()
  })

  it('passes the selected page size to onPageSizeChange as a number, not NaN', () => {
    const onPageSizeChange = vi.fn()
    const container = mount({
      ...base,
      pageSizeOptions: [10, 25, 50],
      onPageSizeChange,
    })
    const select = container.querySelector('select')
    if (!select) throw new Error('Select was never rendered')
    // Drive a real selection through the Select's change contract. The old
    // wiring parsed the DOM event instead of the typed value, so it received
    // `Number(event) === NaN`; the fix wires `onValueChange`, so the handler
    // receives `Number('25') === 25`.
    select.value = '25'
    select.dispatchEvent(new Event('change', { bubbles: true }))
    expect(onPageSizeChange).toHaveBeenCalledTimes(1)
    expect(onPageSizeChange).toHaveBeenCalledWith(25)
    expect(Number.isNaN(onPageSizeChange.mock.calls[0][0])).toBe(false)
  })

  it('renders one page-size option per entry in pageSizeOptions', () => {
    const container = mount({
      ...base,
      pageSizeOptions: [10, 25, 50],
      onPageSizeChange: () => {},
    })
    const options = Array.from(container.querySelectorAll('option')).map((option) => ({
      value: option.value,
      label: option.textContent,
    }))
    expect(options).toEqual([
      { value: '10', label: '10' },
      { value: '25', label: '25' },
      { value: '50', label: '50' },
    ])
  })

  it('forwards className', () => {
    const container = mount({ ...base, className: 'pb-cls' })
    expect(container.innerHTML).toContain('pb-cls')
  })

  it('renders children inside the pagination bar', () => {
    const container = document.createElement('div')
    document.body.appendChild(container)
    disposers.push(
      render(
        () => (
          <PaginationBar {...base}>
            <span data-jump="1">Jump to</span>
          </PaginationBar>
        ),
        container,
      ),
    )
    expect(container.innerHTML).toContain('data-jump="1"')
    expect(container.innerHTML).toContain('Jump to')
  })
})
