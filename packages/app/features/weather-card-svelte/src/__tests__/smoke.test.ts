// @vitest-environment jsdom
/**
 * Unit tests for `@molecule/app-weather-card-svelte` — a port of
 * `@molecule/app-weather-card-react/src/__tests__/smoke.test.ts`: the same
 * test names and the same assertions, with the Svelte binding standing in for
 * the React one.
 *
 * @module
 */

import { createRawSnippet, flushSync, mount, type Snippet, unmount } from 'svelte'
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
vi.mock('@molecule/app-svelte', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useTranslation: () => ({
    t: (_k: string, _v: unknown, opts: { defaultValue?: string }) => opts?.defaultValue ?? '',
  }),
}))

import {
  WeatherCard,
  WeatherCardBody,
  WeatherCardEyebrow,
  WeatherCardFooter,
  WeatherCardHeader,
  WeatherCardMeta,
  WeatherCardTitle,
} from '../index.js'

const raw = (html: string): Snippet => createRawSnippet(() => ({ render: () => html }))

const renderComponent = <P extends Record<string, unknown>>(
  component: Parameters<typeof mount>[0],
  props: P,
): string => {
  const target = document.createElement('div')
  document.body.appendChild(target)
  const instance = mount(component, { target, props })
  flushSync()
  const markup = target.innerHTML
  unmount(instance)
  target.remove()
  return markup
}

describe('package smoke', () => {
  it('module imports without throwing', async () => {
    const mod = await import('../index.js')
    expect(mod).toBeDefined()
    expect(typeof mod).toBe('object')
  })
})

describe('WeatherCard', () => {
  it('renders children and merges className without requiring legacy props', () => {
    const markup = renderComponent(WeatherCard, {
      className: 'wc-custom',
      children: raw('<span data-custom="">Custom conditions</span>'),
    })
    expect(markup).toContain('wc-custom')
    expect(markup).toContain('data-custom=""')
    expect(markup).toContain('Custom conditions')
    expect(markup).not.toContain('<svg')
    expect(markup).not.toContain('°F')
  })

  it('renders children alongside legacy props', () => {
    const markup = renderComponent(WeatherCard, {
      locationName: 'Seattle',
      temperature: 58,
      className: 'wc-legacy',
      children: raw('<p data-extra="">Rain expected</p>'),
    })
    expect(markup).toContain('wc-legacy')
    expect(markup).toContain('Seattle')
    expect(markup).toContain('58°F')
    expect(markup).toContain('data-extra=""')
    expect(markup).toContain('Rain expected')
  })

  it('renders compound sub-components with children, className, and dataMolId', () => {
    const headerHtml = renderComponent(WeatherCardHeader, {
      className: 'wc-header',
      dataMolId: 'wc-header-id',
      children: raw(
        `<div>${renderComponent(WeatherCardEyebrow, {
          className: 'wc-eyebrow',
          dataMolId: 'wc-eyebrow-id',
          children: 'Right now',
        })}${renderComponent(WeatherCardTitle, {
          className: 'wc-title',
          dataMolId: 'wc-title-id',
          children: 'Denver',
        })}</div>`,
      ),
    })
    const bodyHtml = renderComponent(WeatherCardBody, {
      className: 'wc-body',
      dataMolId: 'wc-body-id',
      children: raw('<span>72°F</span>'),
    })
    const metaHtml = renderComponent(WeatherCardMeta, {
      className: 'wc-meta',
      dataMolId: 'wc-meta-id',
      children: raw('<span>Feels like 70°</span>'),
    })
    const footerHtml = renderComponent(WeatherCardFooter, {
      className: 'wc-footer',
      dataMolId: 'wc-footer-id',
      children: raw('<span>Hourly forecast</span>'),
    })
    const markup = renderComponent(WeatherCard, {
      className: 'wc-composed',
      children: raw(`<div>${headerHtml}${bodyHtml}${metaHtml}${footerHtml}</div>`),
    })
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
