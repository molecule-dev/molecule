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
  Card: ({
    children,
    className,
    ['data-mol-id']: molId,
  }: {
    children?: ReactNode
    className?: string
    'data-mol-id'?: string
  }) => createElement('div', { 'data-card': '', 'data-mol-id': molId, className }, children),
}))

const { DefinitionList } = await import('../DefinitionList.js')
const { InfoCard, InfoCardTitle } = await import('../InfoCard.js')

const html = (el: Parameters<typeof renderToStaticMarkup>[0]): string => renderToStaticMarkup(el)

const fields = [
  { label: 'Name', value: 'Acme Inc.' },
  { label: 'Founded', value: '2020' },
]

describe('DefinitionList', () => {
  it('appends children after fields and merges the list class', () => {
    const markup = html(
      createElement(
        DefinitionList,
        { fields, className: 'extra' },
        createElement('dt', null, 'Custom'),
      ),
    )
    expect(markup).toContain('extra')
    expect(markup).toContain('<dt>Custom</dt>')
    expect(markup.indexOf('2020')).toBeLessThan(markup.indexOf('Custom'))
  })

  it('renders every field label and value', () => {
    const markup = html(createElement(DefinitionList, { fields }))
    expect(markup).toContain('Name')
    expect(markup).toContain('Acme Inc.')
    expect(markup).toContain('Founded')
    expect(markup).toContain('2020')
  })

  it('renders the field icon', () => {
    const markup = html(
      createElement(DefinitionList, {
        fields: [{ label: 'L', value: 'V', icon: createElement('i', { 'data-icon': '' }) }],
      }),
    )
    expect(markup).toContain('data-icon=""')
  })

  it('uses a stacked layout at columns=1 and a grid layout at columns>1', () => {
    expect(html(createElement(DefinitionList, { fields, columns: 1 }))).toContain('stack')
    expect(html(createElement(DefinitionList, { fields, columns: 2 }))).toContain('grid')
  })

  it('renders a <dl> with <dt>/<dd> pairs', () => {
    const markup = html(createElement(DefinitionList, { fields }))
    expect(markup.startsWith('<dl')).toBe(true)
    expect(markup).toContain('<dt')
    expect(markup).toContain('<dd')
  })

  it('forwards className', () => {
    const markup = html(createElement(DefinitionList, { fields, className: 'dl-cls' }))
    expect(markup).toContain('dl-cls')
  })
})

describe('InfoCard', () => {
  it('retains the empty header and field list when no children are supplied', () => {
    const markup = html(createElement(InfoCard, {}))
    expect(markup).toMatch(/<header\b[^>]*>.*<h3\b[^>]*>.*<\/h3>.*<\/header>.*<dl\b[^>]*>.*<\/dl>/s)
  })

  it('keeps a styled title heading when children are supplied without fields', () => {
    const markup = html(createElement(InfoCard, { title: 'Company' }, 'Notes'))
    expect(markup).toMatch(
      /<header\b[^>]*>.*<h3\b[^>]*class="[^"]*fontWeight[^"]*"[^>]*>.*Company.*<\/h3>.*<\/header>.*Notes/is,
    )
    expect(markup).not.toContain('<dl')
  })

  it('renders children directly in the styled card', () => {
    const markup = html(
      createElement(InfoCard, { className: 'extra' }, createElement('b', null, 'Custom')),
    )
    expect(markup).toContain('extra')
    expect(markup).toContain('<b>Custom</b>')
    expect(markup).not.toContain('<header')
    expect(markup).not.toContain('<dl')
  })

  it('keeps the legacy heading and fields before children', () => {
    const markup = html(createElement(InfoCard, { fields, title: 'Company' }, 'Custom'))
    expect(markup).toContain('Company')
    expect(markup).toContain('2020')
    expect(markup.indexOf('2020')).toBeLessThan(markup.indexOf('Custom'))
  })

  it('renders compound title children with merged classes and identifier', () => {
    const markup = html(
      createElement(InfoCardTitle, { className: 'extra', dataMolId: 'company-title' }, 'Custom'),
    )
    expect(markup).toContain('<h3')
    expect(markup).toContain('Custom')
    expect(markup).toContain('extra')
    expect(markup).toContain('data-mol-id="company-title"')
  })

  it('renders the title inside an <h3>', () => {
    const markup = html(createElement(InfoCard, { title: 'Company', fields }))
    expect(markup).toContain('<h3')
    expect(markup).toContain('Company')
  })

  it('renders the icon and actions slots', () => {
    const markup = html(
      createElement(InfoCard, {
        title: 'T',
        fields,
        icon: createElement('i', { 'data-icon': '' }),
        actions: createElement('button', { 'data-actions': '' }),
      }),
    )
    expect(markup).toContain('data-icon=""')
    expect(markup).toContain('data-actions=""')
  })

  it('renders the DefinitionList fields', () => {
    const markup = html(createElement(InfoCard, { title: 'T', fields }))
    expect(markup).toContain('Acme Inc.')
    expect(markup).toContain('2020')
  })

  it('sets data-mol-id and forwards className onto the Card', () => {
    const markup = html(
      createElement(InfoCard, { title: 'T', fields, dataMolId: 'info-x', className: 'ic-cls' }),
    )
    expect(markup).toContain('data-mol-id="info-x"')
    expect(markup).toContain('ic-cls')
  })
})
