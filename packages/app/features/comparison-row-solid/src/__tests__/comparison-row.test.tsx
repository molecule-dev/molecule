// @vitest-environment jsdom
/**
 * Unit tests for the Solid `ComparisonRow` — a port of
 * `@molecule/app-comparison-row-react/src/__tests__/comparison-row.test.tsx`:
 * the same behavioral assertions, rendered with Solid in jsdom and asserted
 * on the markup the component produces. The delta's tone is a ClassMap call,
 * so the assertions check which `cm-textTone-<tone>` token the row picked
 * (the same mock the React tests use).
 *
 * @module
 */

import { render } from 'solid-js/web'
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

import type { JSX } from 'solid-js'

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

const disposers: Array<() => void> = []

afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose()
})

/** Render with Solid's browser renderer and dispose after the test. */
function mount(view: () => JSX.Element): HTMLElement {
  const container = document.createElement('div')
  document.body.appendChild(container)
  disposers.push(render(view, container))
  return container
}

describe('ComparisonRow', () => {
  it('renders the label and current value', () => {
    const container = mount(() => <ComparisonRow label="Revenue" current="$12,345" />)
    const markup = container.innerHTML
    expect(markup).toContain('Revenue')
    expect(markup).toContain('$12,345')
  })

  it('renders the previous value (struck through) when present and omits it otherwise', () => {
    const withPrev = mount(() => <ComparisonRow label="R" current="$100" previous="$80" />)
    expect(withPrev.innerHTML).toContain('$80')
    // The strikethrough is an inline style, so the assertion reads the style text.
    expect(withPrev.innerHTML).toContain('text-decoration:line-through')
    const without = mount(() => <ComparisonRow label="R" current="$100" />)
    expect(without.innerHTML).not.toContain('text-decoration:line-through')
  })

  it('renders an up arrow + percentage for a positive delta', () => {
    const container = mount(() => <ComparisonRow label="R" current="$1" deltaPct={12.5} />)
    const markup = container.innerHTML
    expect(markup).toContain('▲')
    expect(markup).toContain('12.5%')
    expect(markup).toContain('cm-textTone-success')
    expect(markup).not.toContain('style=')
  })

  it('renders a down arrow for a negative delta', () => {
    const container = mount(() => <ComparisonRow label="R" current="$1" deltaPct={-8} />)
    const markup = container.innerHTML
    expect(markup).toContain('▼')
    expect(markup).toContain('8.0%')
    expect(markup).toContain('cm-textTone-error')
  })

  it('renders the neutral dash for a zero delta', () => {
    const container = mount(() => <ComparisonRow label="R" current="$1" deltaPct={0} />)
    expect(container.innerHTML).toContain('–')
    expect(container.innerHTML).toContain('cm-textTone-secondary')
  })

  it('uses a custom formatDelta when supplied', () => {
    const container = mount(() => (
      <ComparisonRow
        label="R"
        current="$1"
        deltaPct={5}
        formatDelta={(d) => <span data-fmt>{`delta ${d}`}</span>}
      />
    ))
    const markup = container.innerHTML
    expect(markup).toContain('data-fmt')
    expect(markup).toContain('delta 5')
  })

  it('renders the periodLabel and forwards className', () => {
    const container = mount(() => (
      <ComparisonRow label="R" current="$1" periodLabel="vs. last week" className="cr-cls" />
    ))
    const markup = container.innerHTML
    expect(markup).toContain('vs. last week')
    expect(markup).toContain('cr-cls')
  })

  it('omits the delta chip when deltaPct is not finite', () => {
    const nanContainer = mount(() => <ComparisonRow label="R" current="$1" deltaPct={Number.NaN} />)
    expect(nanContainer.innerHTML).not.toContain('NaN')
    expect(nanContainer.innerHTML).not.toContain('%')
    const infContainer = mount(() => (
      <ComparisonRow label="R" current="$1" deltaPct={Number.POSITIVE_INFINITY} />
    ))
    expect(infContainer.innerHTML).not.toContain('Infinity')
    expect(infContainer.innerHTML).not.toContain('%')
  })

  it('composes children directly without legacy props', () => {
    const container = mount(() => (
      <ComparisonRow className="custom-row">
        <span data-custom="">Custom metric</span>
      </ComparisonRow>
    ))
    expect(container.innerHTML).toContain('custom-row')
    expect(container.innerHTML).toContain('Custom metric')
    expect(container.innerHTML).not.toContain('cm-stack')
  })

  it('renders compound sub-components for header, label, period, values, value, previous, and delta', () => {
    const container = mount(() => (
      <ComparisonRow className="root-cls">
        <ComparisonRowHeader className="hdr-cls" dataMolId="hdr-id">
          <ComparisonRowLabel className="lbl-cls" dataMolId="lbl-id">
            MRR
          </ComparisonRowLabel>
          <ComparisonRowPeriod className="per-cls" dataMolId="per-id">
            vs. last month
          </ComparisonRowPeriod>
        </ComparisonRowHeader>
        <ComparisonRowValues className="vals-cls" dataMolId="vals-id">
          <ComparisonRowValue className="val-cls" dataMolId="val-id">
            $24,800
          </ComparisonRowValue>
          <ComparisonRowPrevious className="prev-cls" dataMolId="prev-id">
            $21,300
          </ComparisonRowPrevious>
          <ComparisonRowDelta tone="success" className="del-cls" dataMolId="del-id">
            +16.4%
          </ComparisonRowDelta>
        </ComparisonRowValues>
      </ComparisonRow>
    ))
    const markup = container.innerHTML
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
