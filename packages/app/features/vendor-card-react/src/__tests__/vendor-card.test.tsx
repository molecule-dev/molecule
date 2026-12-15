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

vi.mock('@molecule/app-ui-react', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  Avatar: ({ src, name }: { src?: string; name?: string }) =>
    createElement('img', { 'data-avatar': src ?? '', 'data-avatar-name': name ?? '' }),
  Card: ({ children, className }: { children?: ReactNode; className?: string }) =>
    createElement('div', { 'data-card': '', className }, children),
}))

const {
  VendorCard,
  VendorCardActions,
  VendorCardBody,
  VendorCardDescription,
  VendorCardHeader,
  VendorCardMeta,
  VendorCardTitle,
} = await import('../VendorCard.js')

const html = (el: Parameters<typeof renderToStaticMarkup>[0]): string => renderToStaticMarkup(el)

describe('VendorCard', () => {
  it('renders the name in an <h3> and the avatar', () => {
    const markup = html(createElement(VendorCard, { name: 'Acme Supplies' }))
    expect(markup).toContain('<h3')
    expect(markup).toContain('Acme Supplies')
    expect(markup).toContain('data-avatar-name="Acme Supplies"')
  })

  it('renders the description when present', () => {
    const markup = html(
      createElement(VendorCard, { name: 'V', description: 'Trusted parts seller' }),
    )
    expect(markup).toContain('Trusted parts seller')
  })

  it('renders the rating (1 decimal) and review count when present', () => {
    const markup = html(createElement(VendorCard, { name: 'V', rating: 4.7, reviewCount: 312 }))
    expect(markup).toContain('4.7')
    expect(markup).toContain('(312)')
  })

  it('renders the memberSince line', () => {
    const markup = html(createElement(VendorCard, { name: 'V', memberSince: 'since 2019' }))
    expect(markup).toContain('since 2019')
  })

  it('renders the badges and actions slots', () => {
    const markup = html(
      createElement(VendorCard, {
        name: 'V',
        badges: createElement('span', { 'data-badges': '' }),
        actions: createElement('button', { 'data-actions': '' }),
      }),
    )
    expect(markup).toContain('data-badges=""')
    expect(markup).toContain('data-actions=""')
  })

  it('forwards className onto the Card', () => {
    const markup = html(createElement(VendorCard, { name: 'V', className: 'vc-cls' }))
    expect(markup).toContain('vc-cls')
  })

  it('renders children without legacy layout and merges className', () => {
    const markup = html(
      createElement(
        VendorCard,
        { className: 'composed-card' },
        createElement('p', { 'data-custom': '' }, 'Custom vendor'),
      ),
    )
    expect(markup).toContain('composed-card')
    expect(markup).toContain('data-custom=""')
    expect(markup).toContain('Custom vendor')
    expect(markup).not.toContain('data-avatar')
  })

  it('renders compound sub-components with className and dataMolId', () => {
    const markup = html(
      createElement(
        VendorCard,
        { className: 'composed-card' },
        createElement(
          VendorCardBody,
          { className: 'body-cls', dataMolId: 'vc-body' },
          createElement(
            VendorCardHeader,
            { className: 'hdr-cls', dataMolId: 'vc-hdr' },
            createElement(
              VendorCardTitle,
              { className: 'title-cls', dataMolId: 'vc-title' },
              'Acme',
            ),
            createElement(
              VendorCardDescription,
              { className: 'desc-cls', dataMolId: 'vc-desc' },
              'Fast shipping',
            ),
          ),
          createElement(VendorCardMeta, { className: 'meta-cls', dataMolId: 'vc-meta' }, '4.9 ★'),
          createElement(VendorCardActions, { className: 'act-cls', dataMolId: 'vc-act' }, 'Follow'),
        ),
      ),
    )
    expect(markup).toContain('data-mol-id="vc-body"')
    expect(markup).toContain('body-cls')
    expect(markup).toContain('data-mol-id="vc-hdr"')
    expect(markup).toContain('hdr-cls')
    expect(markup).toContain('data-mol-id="vc-title"')
    expect(markup).toContain('title-cls')
    expect(markup).toContain('Acme')
    expect(markup).toContain('data-mol-id="vc-desc"')
    expect(markup).toContain('desc-cls')
    expect(markup).toContain('Fast shipping')
    expect(markup).toContain('data-mol-id="vc-meta"')
    expect(markup).toContain('meta-cls')
    expect(markup).toContain('4.9 ★')
    expect(markup).toContain('data-mol-id="vc-act"')
    expect(markup).toContain('act-cls')
    expect(markup).toContain('Follow')
  })

  it('appends custom children alongside legacy vendor props', () => {
    const markup = html(
      createElement(
        VendorCard,
        { name: 'Acme Supplies' },
        createElement('span', { 'data-extra': '' }, 'Verified partner'),
      ),
    )
    expect(markup).toContain('Acme Supplies')
    expect(markup).toContain('data-extra=""')
    expect(markup).toContain('Verified partner')
  })
})
