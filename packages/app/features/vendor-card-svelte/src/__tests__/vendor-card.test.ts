// @vitest-environment jsdom
/**
 * Unit tests for the Svelte `VendorCard` — a port of
 * `@molecule/app-vendor-card-react/src/__tests__/vendor-card.test.tsx`:
 * the same behavioral assertions, rendered with Svelte 5 in jsdom and
 * asserted on the markup the component produces.
 *
 * @module
 */

import { afterEach, describe, expect, it, vi } from 'vitest'

// A ClassMap proxy echoing each accessed member back as its token (e.g.
// `flex`), so tests can assert which cm.* class was applied without a real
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

vi.mock('@molecule/app-ui-svelte', async (importOriginal) => {
  const { default: Avatar } = await import('./stubs/AvatarStub.svelte')
  const { default: Card } = await import('./stubs/CardStub.svelte')
  return { ...(await importOriginal<Record<string, unknown>>()), Avatar, Card }
})

import {
  type ComponentProps,
  createRawSnippet,
  flushSync,
  mount,
  type Snippet,
  unmount,
} from 'svelte'

const {
  VendorCard,
  VendorCardActions,
  VendorCardBody,
  VendorCardDescription,
  VendorCardHeader,
  VendorCardMeta,
  VendorCardTitle,
} = await import('../components.js')
const { default: SlotsHost } = await import('./SlotsHost.svelte')

const raw = (html: string): Snippet => createRawSnippet(() => ({ render: () => html }))

afterEach(() => {
  document.body.innerHTML = ''
})

/** Renders a {@link VendorCard} and returns the markup it produced. */
const render = (props: ComponentProps<typeof VendorCard>): string => {
  const target = document.createElement('div')
  document.body.appendChild(target)
  const component = mount(VendorCard, { target, props })
  const markup = target.innerHTML
  void unmount(component)
  target.remove()
  return markup
}

describe('VendorCard', () => {
  it('renders the name in an <h3> and the avatar', () => {
    const markup = render({ name: 'Acme Supplies' })
    expect(markup).toContain('<h3')
    expect(markup).toContain('Acme Supplies')
    expect(markup).toContain('data-avatar-name="Acme Supplies"')
  })

  it('renders the description when present', () => {
    const markup = render({ name: 'V', description: 'Trusted parts seller' })
    expect(markup).toContain('Trusted parts seller')
  })

  it('renders the rating (1 decimal) and review count when present', () => {
    const markup = render({ name: 'V', rating: 4.7, reviewCount: 312 })
    expect(markup).toContain('4.7')
    expect(markup).toContain('(312)')
  })

  it('renders the memberSince line', () => {
    const markup = render({ name: 'V', memberSince: 'since 2019' })
    expect(markup).toContain('since 2019')
  })

  it('renders the badges and actions slots', () => {
    const target = document.createElement('div')
    document.body.appendChild(target)
    const component = mount(SlotsHost, { target })
    const markup = target.innerHTML
    void unmount(component)
    expect(markup).toContain('data-badges=""')
    expect(markup).toContain('data-actions=""')
  })

  it('forwards className onto the Card', () => {
    const markup = render({ name: 'V', className: 'vc-cls' })
    expect(markup).toContain('vc-cls')
  })

  it('renders children without legacy layout and merges className', () => {
    const markup = render({
      className: 'composed-card',
      children: raw('<p data-custom="">Custom vendor</p>'),
    })
    expect(markup).toContain('composed-card')
    expect(markup).toContain('data-custom=""')
    expect(markup).toContain('Custom vendor')
    expect(markup).not.toContain('data-avatar')
  })

  it('renders compound sub-components with className and dataMolId', () => {
    const parts = [
      {
        comp: VendorCardBody,
        props: { className: 'body-cls', dataMolId: 'vc-body', children: 'body' },
      },
      {
        comp: VendorCardHeader,
        props: { className: 'hdr-cls', dataMolId: 'vc-hdr', children: 'hdr' },
      },
      {
        comp: VendorCardTitle,
        props: { className: 'title-cls', dataMolId: 'vc-title', children: 'Acme' },
      },
      {
        comp: VendorCardDescription,
        props: { className: 'desc-cls', dataMolId: 'vc-desc', children: 'Fast shipping' },
      },
      {
        comp: VendorCardMeta,
        props: { className: 'meta-cls', dataMolId: 'vc-meta', children: '4.9 ★' },
      },
      {
        comp: VendorCardActions,
        props: { className: 'act-cls', dataMolId: 'vc-act', children: 'Follow' },
      },
    ]
    const markup = parts
      .map(({ comp, props }) => {
        const target = document.createElement('div')
        document.body.appendChild(target)
        const component = mount(comp, { target, props })
        flushSync()
        const out = target.innerHTML
        void unmount(component)
        target.remove()
        return out
      })
      .join('')
    expect(markup).toContain('data-mol-id="vc-body"')
    expect(markup).toContain('body-cls')
    expect(markup).toContain('data-mol-id="vc-hdr"')
    expect(markup).toContain('hdr-cls')
    expect(markup).toContain('data-mol-id="vc-title"')
    expect(markup).toContain('title-cls')
    expect(markup).toContain('Acme')
    expect(markup).toContain('data-mol-id="vc-desc"')
    expect(markup).toContain('desc-cls')
    expect(markup).toContain('Fast shipping')
    expect(markup).toContain('data-mol-id="vc-meta"')
    expect(markup).toContain('meta-cls')
    expect(markup).toContain('4.9 ★')
    expect(markup).toContain('data-mol-id="vc-act"')
    expect(markup).toContain('act-cls')
    expect(markup).toContain('Follow')
  })

  it('appends custom children alongside legacy vendor props', () => {
    const markup = render({
      name: 'Acme Supplies',
      children: raw('<span data-extra="">Verified partner</span>'),
    })
    expect(markup).toContain('Acme Supplies')
    expect(markup).toContain('data-extra=""')
    expect(markup).toContain('Verified partner')
  })
})
