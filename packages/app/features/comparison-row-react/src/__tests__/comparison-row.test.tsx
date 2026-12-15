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
        const token = `cm-${String(prop)}`
        // Tone resolvers echo their argument, so assertions can tell which
        // semantic tone (`cm-textTone-success`) the row picked.
        return (...args: unknown[]) => (args.length > 0 ? `${token}-${String(args[0])}` : token)
      },
    }
    return new Proxy({}, handler)
  },
}))

const {
  ComparisonRow,
  ComparisonRowDelta,
  ComparisonRowHeader,
  ComparisonRowLabel,
  ComparisonRowPeriod,
  ComparisonRowPrevious,
  ComparisonRowValue,
  ComparisonRowValues,
} = await import('../index.js')

const html = (el: Parameters<typeof renderToStaticMarkup>[0]): string => renderToStaticMarkup(el)

describe('ComparisonRow', () => {
  it('renders the label and current value', () => {
    const markup = html(createElement(ComparisonRow, { label: 'Revenue', current: '$12,345' }))
    expect(markup).toContain('Revenue')
    expect(markup).toContain('$12,345')
  })

  it('renders the previous value (struck through) when present and omits it otherwise', () => {
    const withPrev = html(
      createElement(ComparisonRow, { label: 'R', current: '$100', previous: '$80' }),
    )
    expect(withPrev).toContain('$80')
    // The strikethrough is an inline style, so the assertion reads the style text.
    expect(withPrev).toContain('text-decoration:line-through')
    const without = html(createElement(ComparisonRow, { label: 'R', current: '$100' }))
    expect(without).not.toContain('text-decoration:line-through')
  })

  it('renders an up arrow + percentage for a positive delta', () => {
    const markup = html(createElement(ComparisonRow, { label: 'R', current: '$1', deltaPct: 12.5 }))
    expect(markup).toContain('▲')
    expect(markup).toContain('12.5%')
    expect(markup).toContain('cm-textTone-success')
    expect(markup).not.toContain('style=')
  })

  it('renders a down arrow for a negative delta', () => {
    const markup = html(createElement(ComparisonRow, { label: 'R', current: '$1', deltaPct: -8 }))
    expect(markup).toContain('▼')
    expect(markup).toContain('8.0%')
    expect(markup).toContain('cm-textTone-error')
  })

  it('renders the neutral dash for a zero delta', () => {
    const markup = html(createElement(ComparisonRow, { label: 'R', current: '$1', deltaPct: 0 }))
    expect(markup).toContain('–')
    expect(markup).toContain('cm-textTone-secondary')
  })

  it('uses a custom formatDelta when supplied', () => {
    const markup = html(
      createElement(ComparisonRow, {
        label: 'R',
        current: '$1',
        deltaPct: 5,
        formatDelta: (d) => createElement('span', { 'data-fmt': '' }, `delta ${d}`),
      }),
    )
    expect(markup).toContain('data-fmt=""')
    expect(markup).toContain('delta 5')
  })

  it('renders the periodLabel and forwards className', () => {
    const markup = html(
      createElement(ComparisonRow, {
        label: 'R',
        current: '$1',
        periodLabel: 'vs. last week',
        className: 'cr-cls',
      }),
    )
    expect(markup).toContain('vs. last week')
    expect(markup).toContain('cr-cls')
  })

  it('omits the delta chip when deltaPct is not finite', () => {
    const nanMarkup = html(
      createElement(ComparisonRow, { label: 'R', current: '$1', deltaPct: Number.NaN }),
    )
    expect(nanMarkup).not.toContain('NaN')
    expect(nanMarkup).not.toContain('%')
    const infMarkup = html(
      createElement(ComparisonRow, {
        label: 'R',
        current: '$1',
        deltaPct: Number.POSITIVE_INFINITY,
      }),
    )
    expect(infMarkup).not.toContain('Infinity')
    expect(infMarkup).not.toContain('%')
  })

  it('composes children directly without legacy props', () => {
    const markup = html(
      createElement(
        ComparisonRow,
        { className: 'custom-row' },
        createElement('span', { 'data-custom': '' }, 'Custom metric'),
      ),
    )
    expect(markup).toContain('custom-row')
    expect(markup).toContain('Custom metric')
    expect(markup).not.toContain('cm-stack')
  })

  it('renders compound sub-components for header, label, period, values, value, previous, and delta', () => {
    const markup = html(
      createElement(
        ComparisonRow,
        { className: 'root-cls' },
        createElement(
          ComparisonRowHeader,
          { className: 'hdr-cls', dataMolId: 'hdr-id' },
          createElement(ComparisonRowLabel, { className: 'lbl-cls', dataMolId: 'lbl-id' }, 'MRR'),
          createElement(
            ComparisonRowPeriod,
            { className: 'per-cls', dataMolId: 'per-id' },
            'vs. last month',
          ),
        ),
        createElement(
          ComparisonRowValues,
          { className: 'vals-cls', dataMolId: 'vals-id' },
          createElement(
            ComparisonRowValue,
            { className: 'val-cls', dataMolId: 'val-id' },
            '$24,800',
          ),
          createElement(
            ComparisonRowPrevious,
            { className: 'prev-cls', dataMolId: 'prev-id' },
            '$21,300',
          ),
          createElement(
            ComparisonRowDelta,
            { tone: 'success', className: 'del-cls', dataMolId: 'del-id' },
            '+16.4%',
          ),
        ),
      ),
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
