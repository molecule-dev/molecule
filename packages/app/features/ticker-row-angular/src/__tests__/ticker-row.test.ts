// @vitest-environment jsdom
/**
 * Unit tests of `TickerRow` — the port of
 * `@molecule/app-ticker-row-react/src/__tests__/ticker-row.test.tsx`. The
 * React suite renders the component with mocked UI dependencies and asserts
 * the markup; this port mounts the same mocked tree through Angular's real
 * renderer (the same `createApplication` + JIT host approach the conformance
 * kit's Angular adapter uses) and asserts the same markup strings.
 *
 * @module
 */

import '@angular/compiler'
import {
  type ApplicationRef,
  ChangeDetectionStrategy,
  Component,
  type ComponentRef,
  createComponent,
  provideZonelessChangeDetection,
  type Type,
} from '@angular/core'
import { createApplication } from '@angular/platform-browser'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { provideDomPlacement } from '@molecule/app-angular'

// Proxy ClassMap echoing each accessed member back as its token (e.g.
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

const {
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
} = await import('../ticker-row.component.js')

/** A mounted spec host: its DOM and a teardown. */
interface Mounted {
  /** The host element whose children the component template produced. */
  readonly host: HTMLElement
  /** Destroys the app and removes the host. */
  destroy(): Promise<void>
}

/**
 * Mounts one standalone component through a JIT host template, written
 * exactly the way an Angular app would write it.
 *
 * @param template - The host template (the component element + projected content).
 * @param component - The component class under test.
 * @param props - The props object the template reads as `p['name']`.
 * @returns The mounted host.
 */
async function mount(
  template: string,
  component: Type<unknown> | Type<unknown>[],
  props: Record<string, unknown> = {},
): Promise<Mounted> {
  const Host = Component({
    selector: 'mol-spec-host',
    standalone: true,
    imports: Array.isArray(component) ? component : [component],
    changeDetection: ChangeDetectionStrategy.Eager,
    template,
  })(
    class SpecHost {
      /** The props the template binds. */
      p: Record<string, unknown> = props
    },
  )
  const appRef: ApplicationRef = await createApplication({
    providers: [provideZonelessChangeDetection(), provideDomPlacement()],
  })
  const ref: ComponentRef<{ p: Record<string, unknown> }> = createComponent(Host, {
    environmentInjector: appRef.injector,
  })
  const host = ref.location.nativeElement as HTMLElement
  document.body.appendChild(host)
  appRef.attachView(ref.hostView)
  appRef.tick()
  return {
    host,
    destroy: async () => {
      appRef.destroy()
      host.remove()
    },
  }
}

/** The input bindings every template carries. */
const BINDINGS =
  `[symbol]="p['symbol']" [name]="p['name']" [icon]="p['icon']" [price]="p['price']"` +
  ` [changePct]="p['changePct']" [changeDisplay]="p['changeDisplay']"` +
  ` [sparkline]="p['sparkline']" [meta]="p['meta']" [className]="p['className']"` +
  ` [onClick]="p['onClick']"`

const mounted: Mounted[] = []

/** Renders the row with the given props (and any projected slot markup). */
const render = async (props: Record<string, unknown> = {}, content = ''): Promise<Mounted> => {
  const m = await mount(
    `<div mol-ticker-row ${BINDINGS}>${content}</div>`,
    TickerRow as Type<unknown>,
    props,
  )
  mounted.push(m)
  return m
}

afterEach(async () => {
  for (const m of mounted.splice(0)) await m.destroy()
})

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
  it('renders the symbol, name, and price', async () => {
    const m = await render({ symbol: 'BTC', name: 'Bitcoin', price: '$67,000' })
    expect(m.host.innerHTML).toContain('BTC')
    expect(m.host.innerHTML).toContain('Bitcoin')
    expect(m.host.innerHTML).toContain('$67,000')
  })

  it('renders an up arrow with the theme success class for a positive change', async () => {
    const m = await render({ symbol: 'X', price: '$1', changePct: 3.21 })
    expect(m.host.innerHTML).toContain('▲')
    expect(m.host.innerHTML).toContain('3.21%')
    expect(m.host.innerHTML).toContain('textSuccess')
    expect(m.host.innerHTML).not.toContain('#22c55e')
    expect(m.host.innerHTML).not.toContain('textError')
  })

  it('renders a down arrow with the theme error class for a negative change', async () => {
    const m = await render({ symbol: 'X', price: '$1', changePct: -1.5 })
    expect(m.host.innerHTML).toContain('▼')
    expect(m.host.innerHTML).toContain('-1.50%')
    expect(m.host.innerHTML).toContain('textError')
    expect(m.host.innerHTML).not.toContain('#ef4444')
  })

  it('announces the change direction in words for screen readers', async () => {
    const up = await render({ symbol: 'X', price: '$1', changePct: 3.21 })
    expect(up.host.innerHTML).toContain('aria-hidden="true"')
    expect(up.host.innerHTML).toContain('srOnly')
    expect(up.host.innerHTML).toContain('Up')
    const flat = await render({ symbol: 'X', price: '$1', changePct: 0 })
    expect(flat.host.innerHTML).toContain('Unchanged')
    expect(flat.host.innerHTML).toContain('0.00%')
  })

  it('uses changeDisplay over the formatted percentage when supplied', async () => {
    const m = await render({ symbol: 'X', price: '$1', changePct: 2, changeDisplay: '+$0.50' })
    expect(m.host.innerHTML).toContain('+$0.50')
    expect(m.host.innerHTML).not.toContain('2.00%')
  })

  it('renders the icon, sparkline, and meta slots', async () => {
    const m = await render(
      { symbol: 'X', price: '$1' },
      `<span slot="icon" data-icon></span><svg slot="sparkline" data-spark></svg><span slot="meta" data-meta></span>`,
    )
    expect(m.host.innerHTML).toContain('data-icon=""')
    expect(m.host.innerHTML).toContain('data-spark=""')
    expect(m.host.innerHTML).toContain('data-meta=""')
  })

  it('marks the row clickable only when onClick is supplied and forwards className', async () => {
    const clickable = await render({ symbol: 'X', price: '$1', onClick: () => {} })
    expect(clickable.host.innerHTML).toContain('cursorPointer')
    expect(clickable.host.innerHTML).toContain('position')
    const plain = await render({ symbol: 'X', price: '$1', className: 'tr-cls' })
    expect(plain.host.innerHTML).not.toContain('cursorPointer')
    expect(plain.host.innerHTML).not.toContain('position')
    expect(plain.host.innerHTML).toContain('tr-cls')
  })

  it('clicking the open button calls onClick', async () => {
    const onClick = vi.fn()
    const m = await render({ symbol: 'BTC', price: '$1', onClick })
    click(openButton(m.host))
    expect(onClick).toHaveBeenCalledTimes(1)
    expect(onClick).toHaveBeenCalledWith()
  })

  it('clicking an inner control does not call onClick', async () => {
    const onClick = vi.fn()
    const onMetaClick = vi.fn()
    const m = await render(
      { symbol: 'BTC', price: '$1', onClick, onMetaClick },
      `<button type="button" slot="meta" data-meta-control (click)="p['onMetaClick']($event)">Watch</button>`,
    )
    const meta = m.host.querySelector('button[data-meta-control]')
    if (!meta) throw new Error('the meta control did not render')
    // The projected control's own handler comes from the spec host's props.
    click(meta)
    expect(onMetaClick).toHaveBeenCalledTimes(1)
    expect(onClick).not.toHaveBeenCalled()
  })

  it('the open button is named by the label', async () => {
    const m = await render({ symbol: 'BTC', name: 'Bitcoin', price: '$1', onClick: () => {} })
    const labelledBy = openButton(m.host).getAttribute('aria-labelledby') ?? ''
    const name = labelledBy
      .split(/\s+/)
      .filter(Boolean)
      .map((id) => document.getElementById(id)?.textContent ?? '')
      .join(' ')
    expect(name).toBe('BTC')
  })

  it('without onClick there is no open button', async () => {
    const m = await render({ symbol: 'BTC', price: '$1' })
    expect(m.host.querySelector('button')).toBeNull()
    expect(m.host.querySelector('div')?.getAttribute('style') ?? '').not.toContain('relative')
  })

  it('ignores non-finite changePct values', async () => {
    const nanView = await render({ symbol: 'BTC', price: '$1', changePct: Number.NaN })
    expect(nanView.host.innerHTML).not.toContain('NaN')
    expect(nanView.host.innerHTML).not.toContain('%')
    const infView = await render({
      symbol: 'BTC',
      price: '$1',
      changePct: Number.POSITIVE_INFINITY,
    })
    expect(infView.host.innerHTML).not.toContain('Infinity')
    expect(infView.host.innerHTML).not.toContain('%')
  })

  it('renders children without legacy wrappers and merges className', async () => {
    const m = await render(
      { className: 'composed-row' },
      '<span data-custom="">Custom content</span>',
    )
    expect(m.host.innerHTML).toContain('composed-row')
    expect(m.host.innerHTML).toContain('data-custom=""')
    expect(m.host.innerHTML).toContain('Custom content')
    expect(m.host.innerHTML).not.toContain('textCenter')
  })

  it('renders compound sub-components with className and dataMolId', async () => {
    const m = await mount(
      `<div mol-ticker-row className="composed-row">
        <div mol-ticker-row-icon className="icon-cls" dataMolId="tr-icon"><span>₿</span></div>
        <div mol-ticker-row-body className="body-cls" dataMolId="tr-body">
          <span mol-ticker-row-symbol className="sym-cls" dataMolId="tr-sym">BTC</span>
          <span mol-ticker-row-name className="name-cls" dataMolId="tr-name">Bitcoin</span>
        </div>
        <div mol-ticker-row-sparkline className="spark-cls" dataMolId="tr-spark"><svg data-spark=""></svg></div>
        <div mol-ticker-row-quote className="quote-cls" dataMolId="tr-quote">
          <span mol-ticker-row-price className="price-cls" dataMolId="tr-price">$67k</span>
          <span mol-ticker-row-change className="chg-cls" dataMolId="tr-chg">+3.2%</span>
        </div>
        <div mol-ticker-row-meta className="meta-cls" dataMolId="tr-meta">$1.3T</div>
      </div>`,
      [
        TickerRow as Type<unknown>,
        TickerRowIcon as Type<unknown>,
        TickerRowBody as Type<unknown>,
        TickerRowSymbol as Type<unknown>,
        TickerRowName as Type<unknown>,
        TickerRowSparkline as Type<unknown>,
        TickerRowQuote as Type<unknown>,
        TickerRowPrice as Type<unknown>,
        TickerRowChange as Type<unknown>,
        TickerRowMeta as Type<unknown>,
      ],
    )
    mounted.push(m)
    const markup = m.host.innerHTML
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

  it('appends custom children alongside legacy ticker props', async () => {
    const m = await render({ symbol: 'ETH', price: '$3,100' }, '<em data-extra="">Staked</em>')
    expect(m.host.innerHTML).toContain('ETH')
    expect(m.host.innerHTML).toContain('$3,100')
    expect(m.host.innerHTML).toContain('data-extra=""')
    expect(m.host.innerHTML).toContain('Staked')
  })
})
