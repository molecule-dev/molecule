// @vitest-environment jsdom
/**
 * Unit tests for the Vue `ChartCard` / `ChartLegend` — a port of
 * `@molecule/app-chart-wrapper-react/src/__tests__/chart-wrapper.test.tsx`:
 * the same test names and the same behavioral assertions, rendered with Vue in
 * jsdom and asserted on the markup the components produce.
 *
 * @module
 */

import { afterEach, describe, expect, it, vi } from 'vitest'

// A ClassMap proxy echoing each accessed member back as its token (e.g.
// `stack`), so tests can assert which cm.* class was applied without a real
// bond — the same mock the React tests use.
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

// The Card marker the React tests mock `@molecule/app-ui-react` with: a
// `data-card` element forwarding the className and the `data-mol-id` it
// received.
vi.mock('@molecule/app-ui-vue', async (importOriginal) => {
  const { defineComponent, h } = await import('vue')
  return {
    ...(await importOriginal<Record<string, unknown>>()),
    Card: defineComponent({
      name: 'Card',
      inheritAttrs: false,
      setup(_props, { attrs, slots }) {
        return () =>
          h(
            'div',
            {
              'data-card': '',
              'data-mol-id': attrs['data-mol-id'],
              class: attrs.className,
            },
            slots.default?.(),
          )
      },
    }),
  }
})

import { createApp, defineComponent, h, type VNodeChild } from 'vue'

import {
  ChartCard,
  ChartCardActions,
  ChartCardBody,
  ChartCardDescription,
  ChartCardFooter,
  ChartCardHeader,
  ChartCardSummary,
  ChartCardTitle,
} from '../ChartCard.js'
import { ChartLegend } from '../ChartLegend.js'

afterEach(() => {
  document.body.innerHTML = ''
})

/** Renders one component and returns the markup it produced. */
const render = (
  component: unknown,
  props: Record<string, unknown>,
  slots?: Record<string, () => VNodeChild[]>,
): string => {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const app = createApp(defineComponent({ render: () => h(component as never, props, slots) }))
  app.mount(host)
  const markup = host.innerHTML
  app.unmount()
  host.remove()
  return markup
}

describe('ChartCard', () => {
  it('renders the title in an <h3> and its children', () => {
    const markup = render(
      ChartCard,
      { title: 'Revenue' },
      {
        default: () => [h('div', { 'data-chart': '' })],
      },
    )
    expect(markup).toContain('<h3')
    expect(markup).toContain('Revenue')
    expect(markup).toContain('data-chart=""')
  })

  it('renders description / actions / summary / footer slots when present and omits them otherwise', () => {
    const full = render(
      ChartCard,
      { title: 'T', description: 'desc-x' },
      {
        default: () => ['x'],
        actions: () => [h('span', { 'data-actions': '' })],
        summary: () => [h('span', { 'data-summary': '' })],
        footer: () => [h('span', { 'data-footer': '' })],
      },
    )
    expect(full).toContain('desc-x')
    expect(full).toContain('data-actions=""')
    expect(full).toContain('data-summary=""')
    expect(full).toContain('data-footer=""')
    const bare = render(ChartCard, { title: 'T' }, { default: () => ['x'] })
    expect(bare).not.toContain('data-actions')
    expect(bare).not.toContain('data-summary')
    expect(bare).not.toContain('data-footer')
    expect(bare).not.toContain('<p')
  })

  it('applies the default 240px minimum chart height', () => {
    const markup = render(ChartCard, { title: 'T' }, { default: () => ['x'] })
    expect(markup).toContain('min-height: 240px')
  })

  it('honours a custom minChartHeight', () => {
    const markup = render(
      ChartCard,
      { title: 'T', minChartHeight: 400 },
      {
        default: () => ['x'],
      },
    )
    expect(markup).toContain('min-height: 400px')
  })

  it('sets data-mol-id and forwards className onto the Card', () => {
    const markup = render(
      ChartCard,
      { title: 'T', dataMolId: 'chart-x', className: 'cc-cls' },
      {
        default: () => ['x'],
      },
    )
    expect(markup).toContain('data-mol-id="chart-x"')
    expect(markup).toContain('cc-cls')
  })

  it('composes freely with children and compound sub-components without requiring title', () => {
    const markup = render(
      ChartCard,
      { className: 'composed-card' },
      {
        default: () => [
          h(ChartCardHeader, null, {
            default: () => [
              h('div', null, [
                h(ChartCardTitle, null, { default: () => ['Revenue'] }),
                h(ChartCardDescription, null, { default: () => ['Last 12 months'] }),
              ]),
              h(ChartCardActions, null, {
                default: () => [h('button', { type: 'button' }, '30d')],
              }),
            ],
          }),
          h(ChartCardSummary, null, { default: () => ['Total 12,345'] }),
          h(
            ChartCardBody,
            { minChartHeight: 320 },
            { default: () => [h('div', { 'data-plot': '' }, 'plot')] },
          ),
          h(ChartCardFooter, null, { default: () => ['Source: ledger'] }),
        ],
      },
    )
    expect(markup).toContain('composed-card')
    expect(markup).toContain('<header')
    expect(markup).toContain('Revenue')
    expect(markup).toContain('Last 12 months')
    expect(markup).toContain('30d')
    expect(markup).toContain('Total 12,345')
    expect(markup).toContain('data-plot=""')
    expect(markup).toContain('Source: ledger')
    expect(markup).toMatch(/min-height:\s*320px/)
  })

  it('forwards className and dataMolId on ChartCard compound sub-components', () => {
    const markup = [
      render(ChartCardHeader, { className: 'h-cls', dataMolId: 'cc-h' }, { default: () => ['H'] }),
      render(ChartCardTitle, { className: 't-cls', dataMolId: 'cc-t' }, { default: () => ['T'] }),
      render(
        ChartCardDescription,
        { className: 'd-cls', dataMolId: 'cc-d' },
        { default: () => ['D'] },
      ),
      render(ChartCardActions, { className: 'a-cls', dataMolId: 'cc-a' }, { default: () => ['A'] }),
      render(ChartCardSummary, { className: 's-cls', dataMolId: 'cc-s' }, { default: () => ['S'] }),
      render(ChartCardBody, { className: 'b-cls', dataMolId: 'cc-b' }, { default: () => ['B'] }),
      render(ChartCardFooter, { className: 'f-cls', dataMolId: 'cc-f' }, { default: () => ['F'] }),
    ].join('')
    for (const token of [
      'h-cls',
      'data-mol-id="cc-h"',
      't-cls',
      'data-mol-id="cc-t"',
      'd-cls',
      'data-mol-id="cc-d"',
      'a-cls',
      'data-mol-id="cc-a"',
      's-cls',
      'data-mol-id="cc-s"',
      'b-cls',
      'data-mol-id="cc-b"',
      'f-cls',
      'data-mol-id="cc-f"',
    ]) {
      expect(markup).toContain(token)
    }
  })
})

describe('ChartLegend', () => {
  const items = [
    { id: 's1', label: 'Series 1', color: '#f00' },
    { id: 's2', label: 'Series 2', color: '#0f0', value: '42' },
  ]

  it('renders every series label', () => {
    const markup = render(ChartLegend, { items })
    expect(markup).toContain('Series 1')
    expect(markup).toContain('Series 2')
  })

  it('renders the swatch color via inline style', () => {
    const markup = render(ChartLegend, { items })
    // The DOM serializes `#f00` through the CSSOM, exactly as React's does.
    expect(markup).toContain('background: rgb(255, 0, 0)')
    expect(markup).toContain('background: rgb(0, 255, 0)')
  })

  it('renders the optional value when present', () => {
    const markup = render(ChartLegend, { items })
    expect(markup).toContain('42')
  })

  it('renders plain spans (no buttons) when onToggle is absent', () => {
    const markup = render(ChartLegend, { items })
    expect(markup).not.toContain('<button')
  })

  it('renders toggle buttons with aria-pressed reflecting visibility when onToggle is given', () => {
    const markup = render(ChartLegend, {
      items: [
        { id: 's1', label: 'A', color: '#f00' },
        { id: 's2', label: 'B', color: '#0f0', hidden: true },
      ],
      onToggle: () => {},
    })
    expect(markup).toContain('<button')
    expect(markup).toContain('aria-pressed="true"')
    expect(markup).toContain('aria-pressed="false"')
  })

  it('forwards className', () => {
    const markup = render(ChartLegend, { items, className: 'leg-cls' })
    expect(markup).toContain('leg-cls')
  })

  it('renders children inside the legend', () => {
    const markup = render(
      ChartLegend,
      { items },
      { default: () => [h('span', { 'data-extra': '' }, 'Custom item')] },
    )
    expect(markup).toContain('data-extra=""')
    expect(markup).toContain('Custom item')
  })
})
