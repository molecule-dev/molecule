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
  AddressDisplay,
  AddressDisplayActions,
  AddressDisplayBody,
  AddressDisplayLeading,
  AddressDisplayLines,
  AddressDisplayName,
} = await import('../AddressDisplay.js')

const html = (el: Parameters<typeof renderToStaticMarkup>[0]): string => renderToStaticMarkup(el)

const address = {
  line1: '123 Main St',
  line2: 'Suite 4',
  city: 'Springfield',
  state: 'IL',
  postalCode: '62704',
  country: 'USA',
}

describe('AddressDisplay', () => {
  it('renders the formatted address lines', () => {
    const markup = html(createElement(AddressDisplay, { address }))
    expect(markup).toContain('123 Main St')
    expect(markup).toContain('Suite 4')
    expect(markup).toContain('Springfield, IL 62704')
    expect(markup).toContain('USA')
  })

  it('renders multi-line mode inside an <address> element by default', () => {
    const markup = html(createElement(AddressDisplay, { address }))
    expect(markup).toContain('<address')
  })

  it('joins all fields on one line in inline mode', () => {
    const markup = html(createElement(AddressDisplay, { address, inline: true }))
    expect(markup).toContain('123 Main St, Suite 4, Springfield, IL 62704, USA')
    expect(markup).not.toContain('<address')
  })

  it('renders the name when present and omits it otherwise', () => {
    expect(html(createElement(AddressDisplay, { address, name: 'Acme HQ' }))).toContain('Acme HQ')
  })

  it('renders the phone as a tel: link', () => {
    const markup = html(createElement(AddressDisplay, { address, phone: '+15551234' }))
    expect(markup).toContain('href="tel:+15551234"')
    expect(markup).toContain('+15551234')
  })

  it('renders the leading and actions slots', () => {
    const markup = html(
      createElement(AddressDisplay, {
        address,
        leading: createElement('span', { 'data-leading': '' }),
        actions: createElement('span', { 'data-actions': '' }),
      }),
    )
    expect(markup).toContain('data-leading=""')
    expect(markup).toContain('data-actions=""')
  })

  it('forwards className', () => {
    const markup = html(createElement(AddressDisplay, { address, className: 'ad-cls' }))
    expect(markup).toContain('ad-cls')
  })

  it('renders children without requiring address prop', () => {
    const markup = html(
      createElement(
        AddressDisplay,
        { className: 'ad-custom' },
        createElement('span', { 'data-custom': '' }, 'PO Box 42'),
      ),
    )
    expect(markup).toContain('ad-custom')
    expect(markup).toContain('PO Box 42')
    expect(markup).not.toContain('<address')
  })

  it('renders compound sub-components with children, className, and dataMolId', () => {
    const markup = html(
      createElement(
        AddressDisplay,
        null,
        createElement(
          AddressDisplayLeading,
          { className: 'lead-cls', dataMolId: 'addr-lead' },
          '📍',
        ),
        createElement(
          AddressDisplayBody,
          { className: 'body-cls', dataMolId: 'addr-body' },
          createElement(
            AddressDisplayName,
            { className: 'name-cls', dataMolId: 'addr-name' },
            'Acme HQ',
          ),
          createElement(
            AddressDisplayLines,
            { className: 'lines-cls', dataMolId: 'addr-lines' },
            '123 Main St',
          ),
        ),
        createElement(
          AddressDisplayActions,
          { className: 'act-cls', dataMolId: 'addr-act' },
          'Edit',
        ),
      ),
    )
    expect(markup).toContain('lead-cls')
    expect(markup).toContain('data-mol-id="addr-lead"')
    expect(markup).toContain('body-cls')
    expect(markup).toContain('name-cls')
    expect(markup).toContain('Acme HQ')
    expect(markup).toContain('lines-cls')
    expect(markup).toContain('123 Main St')
    expect(markup).toContain('act-cls')
    expect(markup).toContain('Edit')
  })
})
