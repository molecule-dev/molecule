// @vitest-environment jsdom
/**
 * Unit tests for the Vue `TickerRow` — a port of
 * `@molecule/app-ticker-row-react/src/__tests__/ticker-row.test.tsx`: the same
 * behavioral assertions, rendered with Vue in jsdom and asserted on the markup
 * the component produces.
 *
 * @module
 */

import { afterEach, describe, expect, it, vi } from 'vitest'

// A ClassMap proxy echoing each accessed member back as its token (e.g.
// `cursorPointer`), so tests can assert which cm.* class was applied without a
// real bond — the same mock the React tests use.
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

import { createApp, defineComponent, h } from 'vue'

import {
  TickerRow,
  TickerRowBody,
  TickerRowChange,
  TickerRowIcon,
  TickerRowMeta,
  TickerRowName,
  TickerRowPrice,
  TickerRowQuote,
  TickerRowSparkline,
  TickerRowSymbol,
} from '../TickerRow.js'

/** The mounted apps, unmounted after each test. */
const apps: Array<ReturnType<typeof createApp>> = []

afterEach(() => {
  for (const app of apps.splice(0)) app.unmount()
  document.body.innerHTML = ''
})

/** Renders a {@link TickerRow} and returns the markup it produced. */
const render = (props: Record<string, unknown>): string => {
  const host = mountRow(props)
  const markup = host.innerHTML
  host.remove()
  return markup
}

/**
 * Mounts a {@link TickerRow} and returns its host element (the string
 * renderer cannot fire events).
 */
const mountRow = (props: Record<string, unknown>): HTMLElement => {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const app = createApp(defineComponent({ render: () => h(TickerRow, props) }))
  app.mount(host)
  apps.push(app)
  return host
}

/** Dispatches a click with the left button on the element. */
const click = (el: Element): void => {
  el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
}

/** The transparent button carrying the row's open action. */
const openButton = (host: HTMLElement): HTMLButtonElement => {
  const el = host.querySelector('button[data-mol-id="ticker-row-open"]')
  if (!el) throw new Error('the open button did not render')
  return el as HTMLButtonElement
}

describe('TickerRow', () => {
  it('renders the symbol, name, and price', () => {
    const markup = render({ symbol: 'BTC', name: 'Bitcoin', price: '$67,000' })
    expect(markup).toContain('BTC')
    expect(markup).toContain('Bitcoin')
    expect(markup).toContain('$67,000')
  })

  it('renders an up arrow with the theme success class for a positive change', () => {
    const markup = render({ symbol: 'X', price: '$1', changePct: 3.21 })
    expect(markup).toContain('▲')
    expect(markup).toContain('3.21%')
    expect(markup).toContain('textSuccess')
    expect(markup).not.toContain('#22c55e')
    expect(markup).not.toContain('textError')
  })

  it('renders a down arrow with the theme error class for a negative change', () => {
    const markup = render({ symbol: 'X', price: '$1', changePct: -1.5 })
    expect(markup).toContain('▼')
    expect(markup).toContain('-1.50%')
    expect(markup).toContain('textError')
    expect(markup).not.toContain('#ef4444')
  })

  it('announces the change direction in words for screen readers', () => {
    const up = render({ symbol: 'X', price: '$1', changePct: 3.21 })
    expect(up).toContain('aria-hidden="true"')
    expect(up).toContain('srOnly')
    expect(up).toContain('Up')
    const flat = render({ symbol: 'X', price: '$1', changePct: 0 })
    expect(flat).toContain('Unchanged')
    expect(flat).toContain('0.00%')
  })

  it('uses changeDisplay over the formatted percentage when supplied', () => {
    const markup = render({ symbol: 'X', price: '$1', changePct: 2, changeDisplay: '+$0.50' })
    expect(markup).toContain('+$0.50')
    expect(markup).not.toContain('2.00%')
  })

  it('renders the icon, sparkline, and meta slots', () => {
    const markup = render({
      symbol: 'X',
      price: '$1',
      icon: h('span', { 'data-icon': '' }),
      sparkline: h('svg', { 'data-spark': '' }),
      meta: h('span', { 'data-meta': '' }),
    })
    expect(markup).toContain('data-icon=""')
    expect(markup).toContain('data-spark=""')
    expect(markup).toContain('data-meta=""')
  })

  it('marks the row clickable only when onClick is supplied and forwards className', () => {
    const clickable = render({ symbol: 'X', price: '$1', onClick: () => {} })
    expect(clickable).toContain('cursorPointer')
    expect(clickable).toContain('position')
    const plain = render({ symbol: 'X', price: '$1', className: 'tr-cls' })
    expect(plain).not.toContain('cursorPointer')
    expect(plain).not.toContain('position')
    expect(plain).toContain('tr-cls')
  })

  it('clicking the open button calls onClick', () => {
    const onClick = vi.fn()
    const host = mountRow({ symbol: 'BTC', price: '$1', onClick })
    click(openButton(host))
    expect(onClick).toHaveBeenCalledTimes(1)
    expect(onClick).toHaveBeenCalledWith()
  })

  it('clicking an inner control does not call onClick', () => {
    const onClick = vi.fn()
    const onMetaClick = vi.fn()
    const host = mountRow({
      symbol: 'BTC',
      price: '$1',
      onClick,
      meta: h('button', { type: 'button', onClick: onMetaClick, 'data-meta-control': '' }, 'Watch'),
    })
    const meta = host.querySelector('button[data-meta-control]')
    if (!meta) throw new Error('the meta control did not render')
    click(meta)
    expect(onMetaClick).toHaveBeenCalledTimes(1)
    expect(onClick).not.toHaveBeenCalled()
  })

  it('the open button is named by the label', () => {
    const host = mountRow({ symbol: 'BTC', name: 'Bitcoin', price: '$1', onClick: () => {} })
    const labelledBy = openButton(host).getAttribute('aria-labelledby') ?? ''
    const name = labelledBy
      .split(/\s+/)
      .filter(Boolean)
      .map((id) => document.getElementById(id)?.textContent ?? '')
      .join(' ')
    expect(name).toBe('BTC')
  })

  it('without onClick there is no open button', () => {
    const host = mountRow({ symbol: 'BTC', price: '$1' })
    expect(host.querySelector('button')).toBeNull()
    expect(host.querySelector('div')?.getAttribute('style') ?? '').not.toContain('relative')
  })

  it('ignores non-finite changePct values', () => {
    const nanMarkup = render({ symbol: 'BTC', price: '$1', changePct: Number.NaN })
    expect(nanMarkup).not.toContain('NaN')
    expect(nanMarkup).not.toContain('%')
    const infMarkup = render({ symbol: 'BTC', price: '$1', changePct: Number.POSITIVE_INFINITY })
    expect(infMarkup).not.toContain('Infinity')
    expect(infMarkup).not.toContain('%')
  })

  it('renders children without legacy wrappers and merges className', () => {
    const host = document.createElement('div')
    document.body.appendChild(host)
    const app = createApp(
      defineComponent({
        render: () =>
          h(TickerRow, { className: 'composed-row' }, () => [
            h('span', { 'data-custom': '' }, 'Custom content'),
          ]),
      }),
    )
    app.mount(host)
    apps.push(app)
    const markup = host.innerHTML
    expect(markup).toContain('composed-row')
    expect(markup).toContain('data-custom=""')
    expect(markup).toContain('Custom content')
    expect(markup).not.toContain('textCenter')
  })

  it('renders compound sub-components with className and dataMolId', () => {
    const host = document.createElement('div')
    document.body.appendChild(host)
    const app = createApp(
      defineComponent({
        render: () =>
          h(TickerRow, { className: 'composed-row' }, () => [
            h(TickerRowIcon, { className: 'icon-cls', dataMolId: 'tr-icon' }, () => [
              h('span', '₿'),
            ]),
            h(TickerRowBody, { className: 'body-cls', dataMolId: 'tr-body' }, () => [
              h(TickerRowSymbol, { className: 'sym-cls', dataMolId: 'tr-sym' }, () => 'BTC'),
              h(TickerRowName, { className: 'name-cls', dataMolId: 'tr-name' }, () => 'Bitcoin'),
            ]),
            h(TickerRowSparkline, { className: 'spark-cls', dataMolId: 'tr-spark' }, () => [
              h('svg', { 'data-spark': '' }),
            ]),
            h(TickerRowQuote, { className: 'quote-cls', dataMolId: 'tr-quote' }, () => [
              h(TickerRowPrice, { className: 'price-cls', dataMolId: 'tr-price' }, () => '$67k'),
              h(TickerRowChange, { className: 'chg-cls', dataMolId: 'tr-chg' }, () => '+3.2%'),
            ]),
            h(TickerRowMeta, { className: 'meta-cls', dataMolId: 'tr-meta' }, () => '$1.3T'),
          ]),
      }),
    )
    app.mount(host)
    apps.push(app)
    const markup = host.innerHTML
    expect(markup).toContain('data-mol-id="tr-icon"')
    expect(markup).toContain('icon-cls')
    expect(markup).toContain('data-mol-id="tr-body"')
    expect(markup).toContain('data-mol-id="tr-sym"')
    expect(markup).toContain('BTC')
    expect(markup).toContain('data-mol-id="tr-name"')
    expect(markup).toContain('Bitcoin')
    expect(markup).toContain('data-mol-id="tr-spark"')
    expect(markup).toContain('data-mol-id="tr-quote"')
    expect(markup).toContain('data-mol-id="tr-price"')
    expect(markup).toContain('$67k')
    expect(markup).toContain('data-mol-id="tr-chg"')
    expect(markup).toContain('+3.2%')
    expect(markup).toContain('data-mol-id="tr-meta"')
    expect(markup).toContain('$1.3T')
  })

  it('appends custom children alongside legacy ticker props', () => {
    const host = document.createElement('div')
    document.body.appendChild(host)
    const app = createApp(
      defineComponent({
        render: () =>
          h(TickerRow, { symbol: 'ETH', price: '$3,100' }, () => [
            h('em', { 'data-extra': '' }, 'Staked'),
          ]),
      }),
    )
    app.mount(host)
    apps.push(app)
    const markup = host.innerHTML
    expect(markup).toContain('ETH')
    expect(markup).toContain('$3,100')
    expect(markup).toContain('data-extra=""')
    expect(markup).toContain('Staked')
  })
})
