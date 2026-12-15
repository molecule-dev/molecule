// @vitest-environment jsdom
/**
 * Unit tests for `@molecule/app-weather-card-vue` — a port of
 * `@molecule/app-weather-card-react/src/__tests__/smoke.test.ts`: the same
 * test names and the same assertions, with the Vue binding standing in for the
 * React one.
 *
 * @module
 */

import { afterEach, describe, expect, it, vi } from 'vitest'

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
vi.mock('@molecule/app-vue', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useTranslation: () => ({
    t: (_k: string, _v: unknown, opts: { defaultValue?: string }) => opts?.defaultValue ?? '',
  }),
}))

import { createApp, defineComponent, h, type VNode } from 'vue'

import {
  WeatherCard,
  WeatherCardBody,
  WeatherCardEyebrow,
  WeatherCardFooter,
  WeatherCardHeader,
  WeatherCardMeta,
  WeatherCardTitle,
} from '../index.js'

afterEach(() => {
  document.body.innerHTML = ''
})

const render = (vnode: () => VNode): string => {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const app = createApp(defineComponent({ render: vnode }))
  app.mount(host)
  const markup = host.innerHTML
  app.unmount()
  host.remove()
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
    const markup = render(() =>
      h(WeatherCard, { className: 'wc-custom' }, () => [
        h('span', { 'data-custom': '' }, 'Custom conditions'),
      ]),
    )
    expect(markup).toContain('wc-custom')
    expect(markup).toContain('data-custom=""')
    expect(markup).toContain('Custom conditions')
    expect(markup).not.toContain('<svg')
    expect(markup).not.toContain('°F')
  })

  it('renders children alongside legacy props', () => {
    const markup = render(() =>
      h(WeatherCard, { locationName: 'Seattle', temperature: 58, className: 'wc-legacy' }, () => [
        h('p', { 'data-extra': '' }, 'Rain expected'),
      ]),
    )
    expect(markup).toContain('wc-legacy')
    expect(markup).toContain('Seattle')
    expect(markup).toContain('58°F')
    expect(markup).toContain('data-extra=""')
    expect(markup).toContain('Rain expected')
  })

  it('renders compound sub-components with children, className, and dataMolId', () => {
    const markup = render(() =>
      h(WeatherCard, { className: 'wc-composed' }, () => [
        h(WeatherCardHeader, { className: 'wc-header', dataMolId: 'wc-header-id' }, () => [
          h('div', {}, [
            h(
              WeatherCardEyebrow,
              { className: 'wc-eyebrow', dataMolId: 'wc-eyebrow-id' },
              () => 'Right now',
            ),
            h(
              WeatherCardTitle,
              { className: 'wc-title', dataMolId: 'wc-title-id' },
              () => 'Denver',
            ),
          ]),
        ]),
        h(WeatherCardBody, { className: 'wc-body', dataMolId: 'wc-body-id' }, () => [
          h('span', {}, '72°F'),
        ]),
        h(WeatherCardMeta, { className: 'wc-meta', dataMolId: 'wc-meta-id' }, () => [
          h('span', {}, 'Feels like 70°'),
        ]),
        h(WeatherCardFooter, { className: 'wc-footer', dataMolId: 'wc-footer-id' }, () => [
          h('span', {}, 'Hourly forecast'),
        ]),
      ]),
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
