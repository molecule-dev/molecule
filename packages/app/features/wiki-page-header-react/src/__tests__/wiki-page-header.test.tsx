import type { ReactNode } from 'react'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'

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

vi.mock('@molecule/app-react', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useTranslation: () => ({
    t: (_key: string, _values: unknown, opts?: { defaultValue?: string }) =>
      opts?.defaultValue ?? _key,
  }),
}))

vi.mock('@molecule/app-ui-react', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  Button: ({ children }: { children?: ReactNode }) =>
    createElement('button', { 'data-button': '' }, children),
}))

const {
  WikiPageHeader,
  WikiPageHeaderActions,
  WikiPageHeaderMain,
  WikiPageHeaderMeta,
  WikiPageHeaderTags,
  WikiPageHeaderTitle,
} = await import('../WikiPageHeader.js')

const html = (el: Parameters<typeof renderToStaticMarkup>[0]): string => renderToStaticMarkup(el)

describe('WikiPageHeader', () => {
  it('renders the title inside an <h1>', () => {
    const markup = html(createElement(WikiPageHeader, { title: 'Getting Started' }))
    expect(markup).toContain('<h1')
    expect(markup).toContain('Getting Started')
  })

  it('renders the breadcrumb slot', () => {
    const markup = html(
      createElement(WikiPageHeader, {
        title: 'T',
        breadcrumb: createElement('nav', { 'data-crumb': '' }),
      }),
    )
    expect(markup).toContain('data-crumb=""')
  })

  it('renders the version, updatedAt, and updatedBy meta', () => {
    const markup = html(
      createElement(WikiPageHeader, {
        title: 'T',
        version: 'v23',
        updatedAt: '2 days ago',
        updatedBy: 'Jane',
      }),
    )
    expect(markup).toContain('v23')
    expect(markup).toContain('Updated')
    expect(markup).toContain('2 days ago')
    expect(markup).toContain('Jane')
  })

  it('renders the Edit / History buttons only when their handlers are supplied', () => {
    const withActions = html(
      createElement(WikiPageHeader, { title: 'T', onEdit: () => {}, onHistory: () => {} }),
    )
    expect(withActions).toContain('Edit')
    expect(withActions).toContain('History')
    const without = html(createElement(WikiPageHeader, { title: 'T' }))
    expect(without).not.toContain('Edit')
    expect(without).not.toContain('History')
  })

  it('renders the tags and extraActions slots', () => {
    const markup = html(
      createElement(WikiPageHeader, {
        title: 'T',
        tags: createElement('span', { 'data-tags': '' }),
        extraActions: createElement('button', { 'data-extra': '' }),
      }),
    )
    expect(markup).toContain('data-tags=""')
    expect(markup).toContain('data-extra=""')
  })

  it('forwards className', () => {
    const markup = html(createElement(WikiPageHeader, { title: 'T', className: 'wph-cls' }))
    expect(markup).toContain('wph-cls')
  })

  it('renders children and merges className without requiring legacy props', () => {
    const markup = html(
      createElement(
        WikiPageHeader,
        { className: 'wph-custom' },
        createElement('span', { 'data-custom': '' }, 'Custom wiki header'),
      ),
    )
    expect(markup).toContain('wph-custom')
    expect(markup).toContain('data-custom=""')
    expect(markup).toContain('Custom wiki header')
    expect(markup).not.toContain('<h1')
  })

  it('renders children alongside legacy props', () => {
    const markup = html(
      createElement(
        WikiPageHeader,
        { title: 'Guide', className: 'wph-legacy' },
        createElement('p', { 'data-extra-child': '' }, 'Extra notice'),
      ),
    )
    expect(markup).toContain('wph-legacy')
    expect(markup).toContain('Guide')
    expect(markup).toContain('data-extra-child=""')
    expect(markup).toContain('Extra notice')
  })

  it('renders compound sub-components with children, className, and dataMolId', () => {
    const markup = html(
      createElement(
        WikiPageHeader,
        { className: 'wph-composed' },
        createElement(
          WikiPageHeaderMain,
          { className: 'wph-main', dataMolId: 'wph-main-id' },
          createElement(
            WikiPageHeaderTitle,
            { className: 'wph-title', dataMolId: 'wph-title-id' },
            'API Reference',
          ),
          createElement(
            WikiPageHeaderActions,
            { className: 'wph-actions', dataMolId: 'wph-actions-id' },
            createElement('button', { type: 'button' }, 'Share'),
          ),
        ),
        createElement(
          WikiPageHeaderMeta,
          { className: 'wph-meta', dataMolId: 'wph-meta-id' },
          createElement('span', null, 'v4'),
          createElement(
            WikiPageHeaderTags,
            { className: 'wph-tags', dataMolId: 'wph-tags-id' },
            createElement('span', null, 'docs'),
          ),
        ),
      ),
    )
    expect(markup).toContain('wph-composed')
    expect(markup).toContain('data-mol-id="wph-main-id"')
    expect(markup).toContain('wph-main')
    expect(markup).toContain('data-mol-id="wph-title-id"')
    expect(markup).toContain('API Reference')
    expect(markup).toContain('data-mol-id="wph-actions-id"')
    expect(markup).toContain('Share')
    expect(markup).toContain('data-mol-id="wph-meta-id"')
    expect(markup).toContain('v4')
    expect(markup).toContain('data-mol-id="wph-tags-id"')
    expect(markup).toContain('docs')
  })
})
