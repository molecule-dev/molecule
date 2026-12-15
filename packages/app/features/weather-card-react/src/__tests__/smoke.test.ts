import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'

vi.mock('@molecule/app-ui', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getClassMap: () =>
    new Proxy(
      {},
      {
        get: (_t, p) =>
          typeof p === 'string' && p === 'cn'
            ? (...args: unknown[]) =>
                args
                  .flat(Infinity)
                  .map((c) => (typeof c === 'function' ? c() : c))
                  .filter((c) => typeof c === 'string' && c.length > 0)
                  .join(' ')
            : (...args: unknown[]) => `mock-${String(p)}-${args.join('-')}`,
      },
    ),
}))
vi.mock('@molecule/app-react', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useTranslation: () => ({
    t: (_k: string, _v: unknown, opts: { defaultValue?: string }) => opts?.defaultValue ?? '',
  }),
}))

const {
  WeatherCard,
  WeatherCardBody,
  WeatherCardEyebrow,
  WeatherCardFooter,
  WeatherCardHeader,
  WeatherCardMeta,
  WeatherCardTitle,
} = await import('../index.js')

const html = (el: Parameters<typeof renderToStaticMarkup>[0]): string => renderToStaticMarkup(el)

describe('package smoke', () => {
  it('module imports without throwing', async () => {
    const mod = await import('../index.js')
    expect(mod).toBeDefined()
    expect(typeof mod).toBe('object')
  })
})

describe('WeatherCard', () => {
  it('renders children and merges className without requiring legacy props', () => {
    const markup = html(
      createElement(
        WeatherCard,
        { className: 'wc-custom' },
        createElement('span', { 'data-custom': '' }, 'Custom conditions'),
      ),
    )
    expect(markup).toContain('wc-custom')
    expect(markup).toContain('data-custom=""')
    expect(markup).toContain('Custom conditions')
    expect(markup).not.toContain('<svg')
    expect(markup).not.toContain('°F')
  })

  it('renders children alongside legacy props', () => {
    const markup = html(
      createElement(
        WeatherCard,
        { locationName: 'Seattle', temperature: 58, className: 'wc-legacy' },
        createElement('p', { 'data-extra': '' }, 'Rain expected'),
      ),
    )
    expect(markup).toContain('wc-legacy')
    expect(markup).toContain('Seattle')
    expect(markup).toContain('58°F')
    expect(markup).toContain('data-extra=""')
    expect(markup).toContain('Rain expected')
  })

  it('renders compound sub-components with children, className, and dataMolId', () => {
    const markup = html(
      createElement(
        WeatherCard,
        { className: 'wc-composed' },
        createElement(
          WeatherCardHeader,
          { className: 'wc-header', dataMolId: 'wc-header-id' },
          createElement(
            'div',
            null,
            createElement(
              WeatherCardEyebrow,
              { className: 'wc-eyebrow', dataMolId: 'wc-eyebrow-id' },
              'Right now',
            ),
            createElement(
              WeatherCardTitle,
              { className: 'wc-title', dataMolId: 'wc-title-id' },
              'Denver',
            ),
          ),
        ),
        createElement(
          WeatherCardBody,
          { className: 'wc-body', dataMolId: 'wc-body-id' },
          createElement('span', null, '72°F'),
        ),
        createElement(
          WeatherCardMeta,
          { className: 'wc-meta', dataMolId: 'wc-meta-id' },
          createElement('span', null, 'Feels like 70°'),
        ),
        createElement(
          WeatherCardFooter,
          { className: 'wc-footer', dataMolId: 'wc-footer-id' },
          createElement('span', null, 'Hourly forecast'),
        ),
      ),
    )
    expect(markup).toContain('wc-composed')
    expect(markup).toContain('data-mol-id="wc-header-id"')
    expect(markup).toContain('wc-header')
    expect(markup).toContain('data-mol-id="wc-eyebrow-id"')
    expect(markup).toContain('Right now')
    expect(markup).toContain('data-mol-id="wc-title-id"')
    expect(markup).toContain('Denver')
    expect(markup).toContain('data-mol-id="wc-body-id"')
    expect(markup).toContain('72°F')
    expect(markup).toContain('data-mol-id="wc-meta-id"')
    expect(markup).toContain('Feels like 70°')
    expect(markup).toContain('data-mol-id="wc-footer-id"')
    expect(markup).toContain('Hourly forecast')
  })
})
