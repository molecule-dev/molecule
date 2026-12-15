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

const {
  DetailHeader,
  DetailHeaderActions,
  DetailHeaderMain,
  DetailHeaderMeta,
  DetailHeaderSubtitle,
  DetailHeaderTitle,
} = await import('../DetailHeader.js')

const html = (el: Parameters<typeof renderToStaticMarkup>[0]): string => renderToStaticMarkup(el)

describe('DetailHeader', () => {
  it('renders the title inside an <h1>', () => {
    const markup = html(createElement(DetailHeader, { title: 'Invoice #42' }))
    expect(markup).toContain('<h1')
    expect(markup).toContain('Invoice #42')
  })

  it('renders the subtitle when present and omits it otherwise', () => {
    expect(html(createElement(DetailHeader, { title: 'T', subtitle: 'due soon' }))).toContain(
      'due soon',
    )
    expect(html(createElement(DetailHeader, { title: 'T' }))).not.toContain('<p')
  })

  it('renders the leading, status, search, and actions slots', () => {
    const markup = html(
      createElement(DetailHeader, {
        title: 'T',
        leading: createElement('span', { 'data-leading': '' }),
        status: createElement('span', { 'data-status': '' }),
        search: createElement('span', { 'data-search': '' }),
        actions: createElement('span', { 'data-actions': '' }),
      }),
    )
    expect(markup).toContain('data-leading=""')
    expect(markup).toContain('data-status=""')
    expect(markup).toContain('data-search=""')
    expect(markup).toContain('data-actions=""')
  })

  it('renders the meta row when present and omits it otherwise', () => {
    const withMeta = html(
      createElement(DetailHeader, { title: 'T', meta: createElement('span', { 'data-meta': '' }) }),
    )
    expect(withMeta).toContain('data-meta=""')
    expect(html(createElement(DetailHeader, { title: 'T' }))).not.toContain('data-meta')
  })

  it('applies the sticky inline style only when sticky is set', () => {
    const sticky = html(createElement(DetailHeader, { title: 'T', sticky: true }))
    expect(sticky).toContain('position:sticky')
    const plain = html(createElement(DetailHeader, { title: 'T' }))
    expect(plain).not.toContain('position:sticky')
  })

  it('sets data-mol-id and forwards className', () => {
    const markup = html(
      createElement(DetailHeader, { title: 'T', dataMolId: 'dh-x', className: 'dh-cls' }),
    )
    expect(markup).toContain('data-mol-id="dh-x"')
    expect(markup).toContain('dh-cls')
  })

  it('composes freely with children and compound sub-components without legacy title prop', () => {
    const markup = html(
      createElement(
        DetailHeader,
        { className: 'composed-hdr' },
        createElement(
          DetailHeaderMain,
          null,
          createElement(DetailHeaderTitle, null, 'Project Beta'),
          createElement(DetailHeaderSubtitle, null, 'Updated now'),
          createElement(
            DetailHeaderActions,
            null,
            createElement('button', { type: 'button', 'data-act': '' }, 'Save'),
          ),
        ),
        createElement(DetailHeaderMeta, null, createElement('span', { 'data-chip': '' }, 'Core')),
      ),
    )
    expect(markup).toContain('composed-hdr')
    expect(markup).toContain('Project Beta')
    expect(markup).toContain('Updated now')
    expect(markup).toContain('data-act=""')
    expect(markup).toContain('data-chip=""')
    expect(markup.match(/<h1/g)?.length).toBe(1)
  })

  it('merges className and forwards dataMolId on compound sub-components', () => {
    const markup = html(
      createElement(
        DetailHeader,
        null,
        createElement(
          DetailHeaderMain,
          { className: 'main-cls', dataMolId: 'dh-main' },
          createElement(DetailHeaderTitle, { className: 'ttl-cls', dataMolId: 'dh-ttl' }, 'T'),
          createElement(DetailHeaderSubtitle, { className: 'sub-cls', dataMolId: 'dh-sub' }, 'S'),
          createElement(DetailHeaderActions, { className: 'act-cls', dataMolId: 'dh-act' }, 'A'),
        ),
        createElement(DetailHeaderMeta, { className: 'meta-cls', dataMolId: 'dh-meta' }, 'M'),
      ),
    )
    expect(markup).toContain('main-cls')
    expect(markup).toContain('data-mol-id="dh-main"')
    expect(markup).toContain('ttl-cls')
    expect(markup).toContain('data-mol-id="dh-ttl"')
    expect(markup).toContain('sub-cls')
    expect(markup).toContain('data-mol-id="dh-sub"')
    expect(markup).toContain('act-cls')
    expect(markup).toContain('data-mol-id="dh-act"')
    expect(markup).toContain('meta-cls')
    expect(markup).toContain('data-mol-id="dh-meta"')
  })
})
