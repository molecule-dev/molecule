// @vitest-environment jsdom
/**
 * Unit tests for `@molecule/app-weather-card-solid` — a port of
 * `@molecule/app-weather-card-react/src/__tests__/smoke.test.ts`: the same
 * test names and the same assertions, with the Solid binding standing in for
 * the React one.
 *
 * @module
 */

import { createComponent } from 'solid-js'
import { render } from 'solid-js/web'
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
vi.mock('@molecule/app-solid', async (importOriginal) => ({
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

const disposers: Array<() => void> = []

afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose()
  document.body.innerHTML = ''
})

function mount(view: () => unknown): HTMLElement {
  const container = document.createElement('div')
  document.body.appendChild(container)
  disposers.push(render(view as Parameters<typeof render>[0], container))
  return container
}

function el(tag: string, attrs: Record<string, string>, text?: string): HTMLElement {
  const node = document.createElement(tag)
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v)
  if (text !== undefined) node.textContent = text
  return node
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
    const container = mount(() =>
      createComponent(WeatherCard, {
        className: 'wc-custom',
        get children() {
          return el('span', { 'data-custom': '' }, 'Custom conditions')
        },
      }),
    )
    expect(container.innerHTML).toContain('wc-custom')
    expect(container.innerHTML).toContain('data-custom=""')
    expect(container.innerHTML).toContain('Custom conditions')
    expect(container.innerHTML).not.toContain('<svg')
    expect(container.innerHTML).not.toContain('°F')
  })

  it('renders children alongside legacy props', () => {
    const container = mount(() =>
      createComponent(WeatherCard, {
        locationName: 'Seattle',
        temperature: 58,
        className: 'wc-legacy',
        get children() {
          return el('p', { 'data-extra': '' }, 'Rain expected')
        },
      }),
    )
    expect(container.innerHTML).toContain('wc-legacy')
    expect(container.innerHTML).toContain('Seattle')
    expect(container.innerHTML).toContain('58°F')
    expect(container.innerHTML).toContain('data-extra=""')
    expect(container.innerHTML).toContain('Rain expected')
  })

  it('renders compound sub-components with children, className, and dataMolId', () => {
    const container = mount(() =>
      createComponent(WeatherCard, {
        className: 'wc-composed',
        get children() {
          return [
            createComponent(WeatherCardHeader, {
              className: 'wc-header',
              dataMolId: 'wc-header-id',
              get children() {
                const wrap = document.createElement('div')
                const eyebrow = createComponent(WeatherCardEyebrow, {
                  className: 'wc-eyebrow',
                  dataMolId: 'wc-eyebrow-id',
                  children: 'Right now',
                })
                const title = createComponent(WeatherCardTitle, {
                  className: 'wc-title',
                  dataMolId: 'wc-title-id',
                  children: 'Denver',
                })
                if (eyebrow instanceof Node) wrap.appendChild(eyebrow)
                if (title instanceof Node) wrap.appendChild(title)
                return wrap
              },
            }),
            createComponent(WeatherCardBody, {
              className: 'wc-body',
              dataMolId: 'wc-body-id',
              get children() {
                return el('span', {}, '72°F')
              },
            }),
            createComponent(WeatherCardMeta, {
              className: 'wc-meta',
              dataMolId: 'wc-meta-id',
              get children() {
                return el('span', {}, 'Feels like 70°')
              },
            }),
            createComponent(WeatherCardFooter, {
              className: 'wc-footer',
              dataMolId: 'wc-footer-id',
              get children() {
                return el('span', {}, 'Hourly forecast')
              },
            }),
          ]
        },
      }),
    )
    expect(container.innerHTML).toContain('wc-composed')
    expect(container.innerHTML).toContain('data-mol-id="wc-header-id"')
    expect(container.innerHTML).toContain('wc-header')
    expect(container.innerHTML).toContain('data-mol-id="wc-eyebrow-id"')
    expect(container.innerHTML).toContain('Right now')
    expect(container.innerHTML).toContain('data-mol-id="wc-title-id"')
    expect(container.innerHTML).toContain('Denver')
    expect(container.innerHTML).toContain('data-mol-id="wc-body-id"')
    expect(container.innerHTML).toContain('72°F')
    expect(container.innerHTML).toContain('data-mol-id="wc-meta-id"')
    expect(container.innerHTML).toContain('Feels like 70°')
    expect(container.innerHTML).toContain('data-mol-id="wc-footer-id"')
    expect(container.innerHTML).toContain('Hourly forecast')
  })
})
