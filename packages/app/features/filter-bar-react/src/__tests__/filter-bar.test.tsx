import type { ReactNode } from 'react'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'

// A Proxy ClassMap that gives each accessed member a `cm-` prefixed token (e.g.
// `cm-trackingWide`), so tests can assert *which* cm.* member a class came from
// without naming the class of any styling library: the prefix keeps a member
// whose name is also a class (`cm-uppercase`) apart from it. It also records
// every token it handed out: a class in the markup that is not one of them was
// written by the component or the caller, which `ownClasses` finds.
const given = vi.hoisted(() => new Set<string>())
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
        const token = `cm-${String(prop)}`
        given.add(token)
        return (..._args: unknown[]) => token
      },
    }
    return new Proxy({}, handler)
  },
}))

// A spy `t` so tests can assert *which* key (and values) an aria-label routes
// through, while still returning the English `defaultValue` — with `{{name}}`
// placeholders filled from the values, the way the real providers interpolate.
const { tSpy } = vi.hoisted(() => ({
  tSpy: vi.fn((key: string, values?: Record<string, unknown>, opts?: { defaultValue?: string }) => {
    let s = opts?.defaultValue ?? key
    if (values) {
      for (const [k, v] of Object.entries(values)) {
        s = s.replaceAll(`{{${k}}}`, String(v))
      }
    }
    return s
  }),
}))

vi.mock('@molecule/app-react', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useTranslation: () => ({ t: tSpy }),
}))

vi.mock('@molecule/app-ui-react', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  Button: ({ children }: { children?: ReactNode }) =>
    createElement('button', { 'data-button': '' }, children),
  Input: ({
    type,
    placeholder,
    value,
    ['aria-label']: ariaLabel,
  }: {
    type?: string
    placeholder?: string
    value?: string
    'aria-label'?: string
  }) =>
    createElement('input', {
      'data-input': '',
      type,
      placeholder,
      value,
      'aria-label': ariaLabel,
      readOnly: true,
    }),
  Select: ({ ['aria-label']: ariaLabel }: { 'aria-label'?: string }) =>
    createElement('select', { 'data-select': '', 'aria-label': ariaLabel }),
}))

const { FilterBar } = await import('../FilterBar.js')
import type { FilterField } from '../types.js'

const html = (el: Parameters<typeof renderToStaticMarkup>[0]): string => renderToStaticMarkup(el)

/** The class tokens the markup carries, from every `class="…"` attribute. */
function classTokens(markup: string): string[] {
  return Array.from(markup.matchAll(/\sclass="([^"]*)"/g)).flatMap(([, value]) =>
    value.split(/\s+/),
  )
}

/**
 * The distinct class tokens the markup carries that the ClassMap never gave: with the
 * echoing ClassMap every `cm.*` call comes back as a recorded `cm-` token, so each of
 * these was written by the component or the caller.
 */
function ownClasses(markup: string): string[] {
  return Array.from(new Set(classTokens(markup).filter((token) => token && !given.has(token))))
}

describe('FilterBar', () => {
  beforeEach(() => {
    tSpy.mockClear()
  })

  it('renders a text input with the field label as aria-label', () => {
    const fields: FilterField[] = [{ id: 'q', type: 'text', label: 'Search' }]
    const markup = html(createElement(FilterBar, { fields, values: {}, onChange: () => {} }))
    expect(markup).toContain('data-input=""')
    expect(markup).toContain('aria-label="Search"')
  })

  it('renders a select control for a select field', () => {
    const fields: FilterField[] = [
      { id: 'status', type: 'select', label: 'Status', options: [{ value: 'a', label: 'A' }] },
    ]
    const markup = html(createElement(FilterBar, { fields, values: {}, onChange: () => {} }))
    expect(markup).toContain('data-select=""')
    expect(markup).toContain('aria-label="Status"')
  })

  it('renders a multi field as a comma-joined text input', () => {
    const fields: FilterField[] = [
      { id: 'tags', type: 'multi', label: 'Tags', options: [{ value: 'x', label: 'X' }] },
    ]
    const markup = html(
      createElement(FilterBar, { fields, values: { tags: ['x', 'y'] }, onChange: () => {} }),
    )
    expect(markup).toContain('value="x, y"')
  })

  it('renders a date-range field as two date inputs with from/to aria-labels', () => {
    const fields: FilterField[] = [{ id: 'created', type: 'date-range', label: 'Created' }]
    const markup = html(createElement(FilterBar, { fields, values: {}, onChange: () => {} }))
    expect(markup).toContain('aria-label="Created from"')
    expect(markup).toContain('aria-label="Created to"')
  })

  it('routes the date-range from/to aria-labels through t() with filterBar keys', () => {
    const fields: FilterField[] = [{ id: 'created', type: 'date-range', label: 'Created' }]
    html(createElement(FilterBar, { fields, values: {}, onChange: () => {} }))
    expect(tSpy).toHaveBeenCalledWith(
      'filterBar.from',
      { label: 'Created' },
      { defaultValue: '{{label}} from' },
    )
    expect(tSpy).toHaveBeenCalledWith(
      'filterBar.to',
      { label: 'Created' },
      { defaultValue: '{{label}} to' },
    )
  })

  it('styles the showLabels eyebrow from cm.* tokens', () => {
    const fields: FilterField[] = [{ id: 'q', type: 'text', label: 'Search' }]
    const labeled = html(
      createElement(FilterBar, { fields, values: {}, onChange: () => {}, showLabels: true }),
    )
    // Eyebrow styling comes from cm.uppercase / cm.trackingWide / cm.textMuted.
    expect(labeled).toContain('cm-trackingWide')
    expect(labeled).toContain('cm-textMuted')
    // Every class in the markup came from the ClassMap: no raw styling-library
    // literal on any element (the old eyebrow literals included).
    expect(ownClasses(labeled)).toEqual([])
  })

  it('renders a clear button only when onClear is supplied', () => {
    const fields: FilterField[] = [{ id: 'q', type: 'text', label: 'Search' }]
    const withClear = html(
      createElement(FilterBar, { fields, values: {}, onChange: () => {}, onClear: () => {} }),
    )
    expect(withClear).toContain('Clear filters')
    const without = html(createElement(FilterBar, { fields, values: {}, onChange: () => {} }))
    expect(without).not.toContain('Clear filters')
  })

  it('renders the actions slot', () => {
    const fields: FilterField[] = [{ id: 'q', type: 'text', label: 'Search' }]
    const markup = html(
      createElement(FilterBar, {
        fields,
        values: {},
        onChange: () => {},
        actions: createElement('span', { 'data-actions': '' }),
      }),
    )
    expect(markup).toContain('data-actions=""')
  })

  it('wraps fields in a <label> showing the field label when showLabels is true', () => {
    const fields: FilterField[] = [{ id: 'q', type: 'text', label: 'Search' }]
    const labeled = html(
      createElement(FilterBar, { fields, values: {}, onChange: () => {}, showLabels: true }),
    )
    expect(labeled).toContain('<label')
    expect(labeled).toContain('Search')
    const unlabeled = html(createElement(FilterBar, { fields, values: {}, onChange: () => {} }))
    expect(unlabeled).not.toContain('<label')
  })

  it('forwards className', () => {
    const fields: FilterField[] = [{ id: 'q', type: 'text', label: 'Search' }]
    const markup = html(
      createElement(FilterBar, { fields, values: {}, onChange: () => {}, className: 'fb-cls' }),
    )
    expect(markup).toContain('fb-cls')
  })

  it('renders custom children inside the root element', () => {
    const fields: FilterField[] = [{ id: 'q', type: 'text', label: 'Search' }]
    const markup = html(
      createElement(
        FilterBar,
        { fields, values: {}, onChange: () => {} },
        createElement('span', { 'data-testid': 'fb-child' }, 'Custom filter'),
      ),
    )
    expect(markup).toContain('data-testid="fb-child"')
    expect(markup).toContain('Custom filter')
  })
})
