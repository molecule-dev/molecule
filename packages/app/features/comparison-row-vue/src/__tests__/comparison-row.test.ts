// @vitest-environment jsdom
/**
 * Unit tests for the Vue `ComparisonRow` — a port of
 * `@molecule/app-comparison-row-react/src/__tests__/comparison-row.test.tsx`:
 * the same behavioral assertions, rendered with Vue in jsdom and asserted on
 * the markup the component produces. The delta's tone is a ClassMap call, so
 * the assertions check which `cm-textTone-<tone>` token the row picked (the
 * same mock the React tests use).
 *
 * @module
 */

import { afterEach, describe, expect, it, vi } from 'vitest'

// A ClassMap proxy echoing each accessed member back as its `cm-<member>`
// token (e.g. `cm-flex`), so tests can assert which cm.* class was applied
// without a real bond, and a member whose name is also a class
// (`cm-uppercase`) stays apart from it — the same mock the React tests use.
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
        const token = `cm-${String(prop)}`
        // Tone resolvers echo their argument, so assertions can tell which
        // semantic tone (`cm-textTone-success`) the row picked.
        return (...args: unknown[]) => (args.length > 0 ? `${token}-${String(args[0])}` : token)
      },
    }
    return new Proxy({}, handler)
  },
}))

import { createApp, defineComponent, h, type VNodeChild } from 'vue'

import {
  ComparisonRow,
  ComparisonRowDelta,
  ComparisonRowHeader,
  ComparisonRowLabel,
  ComparisonRowPeriod,
  ComparisonRowPrevious,
  ComparisonRowValue,
  ComparisonRowValues,
} from '../index.js'

afterEach(() => {
  document.body.innerHTML = ''
})

/** Renders a {@link ComparisonRow} and returns the markup it produced. */
const render = (
  props: Record<string, unknown>,
  slots?: Record<string, () => VNodeChild[]>,
): string => {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const app = createApp(defineComponent({ render: () => h(ComparisonRow, props, slots) }))
  app.mount(host)
  const markup = host.innerHTML
  app.unmount()
  host.remove()
  return markup
}

describe('ComparisonRow', () => {
  it('renders the label and current value', () => {
    const markup = render({ label: 'Revenue', current: '$12,345' })
    expect(markup).toContain('Revenue')
    expect(markup).toContain('$12,345')
  })

  it('renders the previous value (struck through) when present and omits it otherwise', () => {
    const withPrev = render({ label: 'R', current: '$100', previous: '$80' })
    expect(withPrev).toContain('$80')
    // The strikethrough is an inline style, so the assertion reads the style text.
    expect(withPrev).toContain('text-decoration: line-through')
    const without = render({ label: 'R', current: '$100' })
    expect(without).not.toContain('text-decoration: line-through')
  })

  it('renders an up arrow + percentage for a positive delta', () => {
    const markup = render({ label: 'R', current: '$1', deltaPct: 12.5 })
    expect(markup).toContain('▲')
    expect(markup).toContain('12.5%')
    expect(markup).toContain('cm-textTone-success')
    expect(markup).not.toContain('style=')
  })

  it('renders a down arrow for a negative delta', () => {
    const markup = render({ label: 'R', current: '$1', deltaPct: -8 })
    expect(markup).toContain('▼')
    expect(markup).toContain('8.0%')
    expect(markup).toContain('cm-textTone-error')
  })

  it('renders the neutral dash for a zero delta', () => {
    const markup = render({ label: 'R', current: '$1', deltaPct: 0 })
    expect(markup).toContain('–')
    expect(markup).toContain('cm-textTone-secondary')
  })

  it('uses a custom formatDelta when supplied', () => {
    const markup = render({
      label: 'R',
      current: '$1',
      deltaPct: 5,
      formatDelta: (d: number) => h('span', { 'data-fmt': '' }, `delta ${d}`),
    })
    expect(markup).toContain('data-fmt=""')
    expect(markup).toContain('delta 5')
  })

  it('renders the periodLabel and forwards className', () => {
    const markup = render({
      label: 'R',
      current: '$1',
      periodLabel: 'vs. last week',
      className: 'cr-cls',
    })
    expect(markup).toContain('vs. last week')
    expect(markup).toContain('cr-cls')
  })

  it('omits the delta chip when deltaPct is not finite', () => {
    const nanMarkup = render({ label: 'R', current: '$1', deltaPct: Number.NaN })
    expect(nanMarkup).not.toContain('NaN')
    expect(nanMarkup).not.toContain('%')
    const infMarkup = render({ label: 'R', current: '$1', deltaPct: Number.POSITIVE_INFINITY })
    expect(infMarkup).not.toContain('Infinity')
    expect(infMarkup).not.toContain('%')
  })

  it('composes children directly without legacy props', () => {
    const markup = render(
      { className: 'custom-row' },
      { default: () => [h('span', { 'data-custom': '' }, 'Custom metric')] },
    )
    expect(markup).toContain('custom-row')
    expect(markup).toContain('Custom metric')
    expect(markup).not.toContain('cm-stack')
  })

  it('renders compound sub-components for header, label, period, values, value, previous, and delta', () => {
    const markup = render(
      { className: 'root-cls' },
      {
        default: () => [
          h(
            ComparisonRowHeader,
            { className: 'hdr-cls', dataMolId: 'hdr-id' },
            {
              default: () => [
                h(
                  ComparisonRowLabel,
                  { className: 'lbl-cls', dataMolId: 'lbl-id' },
                  { default: () => ['MRR'] },
                ),
                h(
                  ComparisonRowPeriod,
                  { className: 'per-cls', dataMolId: 'per-id' },
                  { default: () => ['vs. last month'] },
                ),
              ],
            },
          ),
          h(
            ComparisonRowValues,
            { className: 'vals-cls', dataMolId: 'vals-id' },
            {
              default: () => [
                h(
                  ComparisonRowValue,
                  { className: 'val-cls', dataMolId: 'val-id' },
                  { default: () => ['$24,800'] },
                ),
                h(
                  ComparisonRowPrevious,
                  { className: 'prev-cls', dataMolId: 'prev-id' },
                  { default: () => ['$21,300'] },
                ),
                h(
                  ComparisonRowDelta,
                  { tone: 'success', className: 'del-cls', dataMolId: 'del-id' },
                  { default: () => ['+16.4%'] },
                ),
              ],
            },
          ),
        ],
      },
    )
    expect(markup).toContain('hdr-cls')
    expect(markup).toContain('data-mol-id="hdr-id"')
    expect(markup).toContain('lbl-cls')
    expect(markup).toContain('MRR')
    expect(markup).toContain('per-cls')
    expect(markup).toContain('vs. last month')
    expect(markup).toContain('vals-cls')
    expect(markup).toContain('val-cls')
    expect(markup).toContain('$24,800')
    expect(markup).toContain('prev-cls')
    expect(markup).toContain('$21,300')
    expect(markup).toContain('del-cls')
    expect(markup).toContain('cm-textTone-success')
    expect(markup).toContain('+16.4%')
  })
})
