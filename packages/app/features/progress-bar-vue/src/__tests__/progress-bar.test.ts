// @vitest-environment jsdom
/**
 * Unit tests for the Vue `ProgressBar` / `ProgressCard` — a port of
 * `@molecule/app-progress-bar-react/src/__tests__/progress-bar.test.tsx`: the
 * same behavioral assertions, rendered with Vue in jsdom and asserted on the
 * markup the components produce.
 *
 * @module
 */

import { afterEach, describe, expect, it, vi } from 'vitest'

import { createSimpleI18nProvider, setProvider } from '@molecule/app-i18n'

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
// `data-card` element carrying the className it received.
vi.mock('@molecule/app-ui-vue', async (importOriginal) => {
  const { defineComponent, h } = await import('vue')
  return {
    ...(await importOriginal<Record<string, unknown>>()),
    Card: defineComponent({
      name: 'Card',
      props: { className: String },
      setup(props, { slots }) {
        return () => h('div', { 'data-card': '', class: props.className }, slots.default?.())
      },
    }),
  }
})

import { createApp, defineComponent, h, type VNodeChild } from 'vue'

import { ProgressBar } from '../ProgressBar.js'
import { ProgressCard } from '../ProgressCard.js'
import {
  ProgressCardDescription,
  ProgressCardFooter,
  ProgressCardHeader,
  ProgressCardHeading,
  ProgressCardTitle,
  ProgressCardValue,
} from '../ProgressCardParts.js'

afterEach(() => {
  document.body.innerHTML = ''
  // Reset the global i18n singleton to a clean English provider so a locale
  // override registered in one test can't bleed into the next.
  setProvider(createSimpleI18nProvider('en'))
})

/** Renders a component with the given props (and optional slots) and returns the markup. */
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

describe('ProgressBar', () => {
  it('renders the label and valueLabel header row when given', () => {
    const markup = render(ProgressBar, { value: 50, label: 'Storage', valueLabel: '50%' })
    expect(markup).toContain('Storage')
    expect(markup).toContain('50%')
  })

  it('omits the header row when neither label nor valueLabel is given', () => {
    const markup = render(ProgressBar, { value: 50 })
    expect(markup).not.toContain('<span')
  })

  it('exposes progressbar a11y attributes', () => {
    const markup = render(ProgressBar, { value: 30, max: 60 })
    expect(markup).toContain('role="progressbar"')
    expect(markup).toContain('aria-valuenow="30"')
    expect(markup).toContain('aria-valuemin="0"')
    expect(markup).toContain('aria-valuemax="60"')
  })

  it('names the track with the default t() label when no label prop is given', () => {
    const markup = render(ProgressBar, { value: 50 })
    expect(markup).toContain('aria-label="Progress"')
  })

  it('names the track with the rendered label via aria-labelledby', () => {
    const markup = render(ProgressBar, { value: 50, label: 'Storage' })
    const id = /<span id="([^"]+)"/.exec(markup)?.[1]
    expect(id).toBeTruthy()
    expect(markup).toContain(`aria-labelledby="${id}"`)
    expect(markup).not.toContain('aria-label="Progress"')
  })

  it('lets the labelledBy prop win over the rendered label and the default name', () => {
    const labelled = render(ProgressBar, { value: 50, label: 'Storage', labelledBy: 'ext-title' })
    expect(labelled).toContain('aria-labelledby="ext-title"')
    expect(labelled).not.toContain('aria-label="Progress"')
    expect(labelled).not.toContain('<span id=')

    const bare = render(ProgressBar, { value: 50, labelledBy: 'ext-title' })
    expect(bare).toContain('aria-labelledby="ext-title"')
    expect(bare).not.toContain('aria-label="Progress"')
  })

  it('forwards describedBy as aria-describedby', () => {
    const markup = render(ProgressBar, { value: 50, describedBy: 'ext-desc' })
    expect(markup).toContain('aria-describedby="ext-desc"')
  })

  it('lets a locale bond translate the default accessible name', () => {
    setProvider(
      createSimpleI18nProvider('en', [
        {
          code: 'en',
          name: 'English',
          translations: { 'progressBar.label': 'Avance' },
        },
      ]),
    )
    const markup = render(ProgressBar, { value: 50 })
    expect(markup).toContain('aria-label="Avance"')
  })

  it('sets the fill width to value/max as a percentage', () => {
    expect(render(ProgressBar, { value: 25, max: 100 })).toContain('width: 25%')
    expect(render(ProgressBar, { value: 50, max: 200 })).toContain('width: 25%')
  })

  it('clamps the fill width to the 0–100 range', () => {
    expect(render(ProgressBar, { value: 500, max: 100 })).toContain('width: 100%')
    expect(render(ProgressBar, { value: -10, max: 100 })).toContain('width: 0%')
  })

  it('renders 0% width when max is 0', () => {
    expect(render(ProgressBar, { value: 10, max: 0 })).toContain('width: 0%')
  })

  it('forwards className', () => {
    const markup = render(ProgressBar, { value: 10, className: 'pb-cls' })
    expect(markup).toContain('pb-cls')
  })

  it('renders children below the track', () => {
    const markup = render(
      ProgressBar,
      { value: 50 },
      { default: () => [h('div', { 'data-pb-child': '' }, 'Extra info')] },
    )
    expect(markup).toContain('data-pb-child=""')
    expect(markup).toContain('Extra info')
  })
})

describe('ProgressCard', () => {
  it('renders the title inside an <h3>', () => {
    const markup = render(ProgressCard, { title: 'Budget', value: 40 })
    expect(markup).toContain('<h3')
    expect(markup).toContain('Budget')
  })

  it('renders the description and icon when present', () => {
    const markup = render(
      ProgressCard,
      { title: 'T', value: 40, description: 'desc-x' },
      { icon: () => [h('i', { 'data-icon': '' })] },
    )
    expect(markup).toContain('desc-x')
    expect(markup).toContain('data-icon=""')
  })

  it('renders the valueLabel', () => {
    const markup = render(ProgressCard, { title: 'T', value: 40, valueLabel: '40%' })
    expect(markup).toContain('40%')
  })

  it('renders the inner ProgressBar', () => {
    const markup = render(ProgressCard, { title: 'T', value: 40 })
    expect(markup).toContain('role="progressbar"')
  })

  it('names the bar by the title and describes it by the description', () => {
    const plain = render(ProgressCard, { title: 'Budget', value: 40 })
    const titleId = /<h3 id="([^"]+)"/.exec(plain)?.[1]
    expect(titleId).toBeTruthy()
    expect(plain).toContain(`aria-labelledby="${titleId}"`)
    expect(plain).not.toContain('aria-describedby')

    const described = render(ProgressCard, {
      title: 'T',
      value: 40,
      description: '8.5 GB of 10 GB',
    })
    const descId = /<p id="([^"]+)"/.exec(described)?.[1]
    expect(descId).toBeTruthy()
    expect(described).toContain(`aria-describedby="${descId}"`)
  })

  it('renders the children slot below the bar', () => {
    const markup = render(
      ProgressCard,
      { title: 'T', value: 40 },
      {
        default: () => [h('div', { 'data-extra': '' })],
      },
    )
    expect(markup).toContain('data-extra=""')
  })

  it('forwards className onto the Card', () => {
    const markup = render(ProgressCard, { title: 'T', value: 40, className: 'pc-cls' })
    expect(markup).toContain('pc-cls')
  })

  it('renders custom children without legacy title or value props', () => {
    const markup = render(
      ProgressCard,
      { className: 'custom-pc' },
      { default: () => [h('div', { 'data-custom': '' }, 'Custom body')] },
    )
    expect(markup).toContain('custom-pc')
    expect(markup).toContain('Custom body')
    expect(markup).not.toContain('<h3')
    expect(markup).not.toContain('role="progressbar"')
  })

  it('composes compound sub-components with className and dataMolId', () => {
    const markup = render(
      ProgressCard,
      {},
      {
        default: () => [
          h(
            ProgressCardHeader,
            { className: 'hdr-cls', dataMolId: 'pc-hdr' },
            {
              default: () => [
                h(
                  ProgressCardHeading,
                  { className: 'hdg-cls', dataMolId: 'pc-hdg' },
                  {
                    default: () => [
                      h(
                        ProgressCardTitle,
                        { id: 't1', className: 'ttl-cls', dataMolId: 'pc-ttl' },
                        { default: () => ['Quota'] },
                      ),
                      h(
                        ProgressCardDescription,
                        { id: 'd1', className: 'dsc-cls', dataMolId: 'pc-dsc' },
                        { default: () => ['Used space'] },
                      ),
                    ],
                  },
                ),
                h(
                  ProgressCardValue,
                  { className: 'val-cls', dataMolId: 'pc-val' },
                  { default: () => ['75%'] },
                ),
              ],
            },
          ),
          h(ProgressBar, { value: 75, labelledBy: 't1', describedBy: 'd1' }),
          h(
            ProgressCardFooter,
            { className: 'ftr-cls', dataMolId: 'pc-ftr' },
            { default: () => ['Resets monthly'] },
          ),
        ],
      },
    )
    expect(markup).toContain('hdr-cls')
    expect(markup).toContain('data-mol-id="pc-hdr"')
    expect(markup).toContain('hdg-cls')
    expect(markup).toContain('data-mol-id="pc-hdg"')
    expect(markup).toContain('ttl-cls')
    expect(markup).toContain('data-mol-id="pc-ttl"')
    expect(markup).toContain('dsc-cls')
    expect(markup).toContain('data-mol-id="pc-dsc"')
    expect(markup).toContain('val-cls')
    expect(markup).toContain('data-mol-id="pc-val"')
    expect(markup).toContain('ftr-cls')
    expect(markup).toContain('data-mol-id="pc-ftr"')
    expect(markup).toContain('aria-labelledby="t1"')
    expect(markup).toContain('aria-describedby="d1"')
  })
})
