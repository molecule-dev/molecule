// @vitest-environment jsdom
/**
 * Unit tests for the Vue `PageHeader` and `HeroSection` — a port of
 * `@molecule/app-page-chrome-react/src/__tests__/page-chrome.test.tsx`: the
 * same behavioral assertions, rendered with Vue in jsdom and asserted on the
 * markup the components produce.
 *
 * @module
 */

import { afterEach, describe, expect, it, vi } from 'vitest'

// A Proxy ClassMap that gives each accessed member a `cm-` token, so tests can
// assert *which* cm.* member a class came from without naming the class of any
// styling library. `fontWeight` / `textSize` name their argument
// (`cm-fontWeight-extrabold`, `cm-textSize-4xl`), so the emphasis assertions
// can only pass when the weight is derived from the argument — the same mock
// the React package's own tests use. It also records every token it handed
// out: a class in the markup that is not one of them was written by the
// component itself, which `ownClasses` finds.
const given = vi.hoisted(() => new Set<string>())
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
        if (prop === 'fontWeight') {
          return (w: string) => {
            const token = `cm-fontWeight-${w}`
            given.add(token)
            return token
          }
        }
        if (prop === 'textSize') {
          return (s: string) => {
            const token = `cm-textSize-${s}`
            given.add(token)
            return token
          }
        }
        const token = `cm-${String(prop)}`
        given.add(token)
        return (..._args: unknown[]) => token
      },
    }
    return new Proxy({}, handler)
  },
}))

import { createApp, defineComponent, h, type VNodeChild } from 'vue'

import {
  HeroSection,
  HeroSectionActions,
  HeroSectionContent,
  HeroSectionDescription,
  HeroSectionEyebrow,
  HeroSectionMedia,
  HeroSectionTitle,
  PageHeader,
  PageHeaderActions,
  PageHeaderHeading,
  PageHeaderMeta,
  PageHeaderRow,
  PageHeaderSubtitle,
  PageHeaderTitle,
} from '../index.js'

/** Every class token the markup carries, in document order. */
function classTokens(markup: string): string[] {
  return Array.from(markup.matchAll(/\sclass="([^"]*)"/g)).flatMap(([, value]) =>
    value.split(/\s+/),
  )
}

/**
 * The distinct class tokens the markup carries that the ClassMap never gave, in order: with the
 * echoing ClassMap every `cm.*` call comes back as a member's name, so each of these the component
 * wrote itself.
 */
function ownClasses(markup: string): string[] {
  return Array.from(new Set(classTokens(markup).filter((token) => token && !given.has(token))))
}

afterEach(() => {
  document.body.innerHTML = ''
})

/** Renders one component with the given props and returns the markup it produced. */
const render = (
  component: Parameters<typeof h>[0],
  props: Record<string, unknown> = {},
  slots?: Record<string, () => VNodeChild[]>,
): string => {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const app = createApp(defineComponent({ render: () => h(component, props, slots) }))
  app.mount(host)
  const markup = host.innerHTML
  app.unmount()
  host.remove()
  return markup
}

describe('HeroSection', () => {
  it('renders the title inside an <h1>', () => {
    const markup = render(HeroSection, { title: 'Welcome' })
    expect(markup).toContain('<h1')
    expect(markup).toContain('Welcome')
  })

  it('renders the eyebrow when present and omits it otherwise', () => {
    expect(render(HeroSection, { title: 'T', eyebrow: 'NEW' })).toContain('NEW')
    expect(render(HeroSection, { title: 'T' })).not.toContain('NEW')
  })

  it('renders the description when present and omits it otherwise', () => {
    expect(render(HeroSection, { title: 'T', description: 'desc-x' })).toContain('desc-x')
    expect(render(HeroSection, { title: 'T' })).not.toContain('<p')
  })

  it('renders the primary and secondary action slots', () => {
    const markup = render(HeroSection, {
      title: 'T',
      primaryAction: h('button', { 'data-primary': '' }),
      secondaryAction: h('button', { 'data-secondary': '' }),
    })
    expect(markup).toContain('data-primary=""')
    expect(markup).toContain('data-secondary=""')
  })

  it('renders the media slot when present and omits it otherwise', () => {
    const withMedia = render(HeroSection, { title: 'T', media: h('img', { 'data-media': '' }) })
    expect(withMedia).toContain('data-media=""')
    expect(render(HeroSection, { title: 'T' })).not.toContain('data-media')
  })

  it('renders node props passed as same-named slots', () => {
    const markup = render(
      HeroSection,
      {},
      {
        title: () => ['Slot title'],
        media: () => [h('img', { 'data-media': '' })],
      },
    )
    expect(markup).toContain('Slot title')
    expect(markup).toContain('data-media=""')
  })

  it('sets data-mol-id and forwards className', () => {
    const markup = render(HeroSection, { title: 'T', dataMolId: 'hero-x', className: 'hero-cls' })
    expect(markup).toContain('data-mol-id="hero-x"')
    expect(markup).toContain('hero-cls')
  })

  it('renders children directly without requiring title', () => {
    const markup = render(
      HeroSection,
      { className: 'custom-hero' },
      { default: () => [h('div', { 'data-composed': '' }, 'Custom hero')] },
    )
    expect(markup).toContain('custom-hero')
    expect(markup).toContain('data-composed=""')
    expect(markup).not.toContain('<h1')
  })

  it('renders compound sub-components with children and className', () => {
    expect(
      render(
        HeroSectionContent,
        { align: 'center', className: 'c-cls', dataMolId: 'hs-c' },
        { default: () => ['Col'] },
      ),
    ).toContain('c-cls')
    expect(
      render(
        HeroSectionEyebrow,
        { className: 'e-cls', dataMolId: 'hs-e' },
        { default: () => ['NEW'] },
      ),
    ).toContain('e-cls')
    expect(
      render(
        HeroSectionTitle,
        { className: 't-cls', dataMolId: 'hs-t' },
        { default: () => ['Headline'] },
      ),
    ).toContain('t-cls')
    expect(
      render(
        HeroSectionDescription,
        { className: 'd-cls', dataMolId: 'hs-d' },
        { default: () => ['Ship faster'] },
      ),
    ).toContain('d-cls')
    expect(
      render(
        HeroSectionActions,
        { className: 'a-cls', dataMolId: 'hs-a' },
        { default: () => ['Go'] },
      ),
    ).toContain('a-cls')
    expect(
      render(
        HeroSectionMedia,
        { className: 'm-cls', dataMolId: 'hs-m' },
        { default: () => ['Img'] },
      ),
    ).toContain('m-cls')
  })
})

describe('PageHeader', () => {
  it('renders the title inside an <h1>', () => {
    const markup = render(PageHeader, { title: 'Dashboard' })
    expect(markup).toContain('<h1')
    expect(markup).toContain('Dashboard')
  })

  it('renders the subtitle when present and omits it otherwise', () => {
    expect(render(PageHeader, { title: 'T', subtitle: 'sub-x' })).toContain('sub-x')
    expect(render(PageHeader, { title: 'T' })).not.toContain('<p')
  })

  it('renders the icon, breadcrumbs, actions, and meta slots', () => {
    const markup = render(PageHeader, {
      title: 'T',
      icon: h('i', { 'data-icon': '' }),
      breadcrumbs: h('nav', { 'data-crumbs': '' }),
      actions: h('button', { 'data-actions': '' }),
      meta: h('span', { 'data-meta': '' }),
    })
    expect(markup).toContain('data-icon=""')
    expect(markup).toContain('data-crumbs=""')
    expect(markup).toContain('data-actions=""')
    expect(markup).toContain('data-meta=""')
  })

  it('omits the meta row when meta is absent', () => {
    const markup = render(PageHeader, { title: 'T' })
    expect(markup).not.toContain('data-meta')
  })

  it('emphasis="extrabold" emits the 4xl extrabold weight via cm.fontWeight', () => {
    const extrabold = render(PageHeader, { title: 'T', emphasis: 'extrabold' })
    expect(extrabold).toContain('cm-textSize-4xl')
    expect(extrabold).toContain('cm-fontWeight-extrabold')
    // The old raw tracking literal is gone: nothing outside the ClassMap.
    expect(ownClasses(extrabold)).toEqual([])
  })

  it('emphasis="normal" (default) emits the 3xl bold weight, never cm-fontWeight-extrabold', () => {
    const normal = render(PageHeader, { title: 'T' })
    expect(normal).toContain('cm-textSize-3xl')
    expect(normal).toContain('cm-fontWeight-bold')
    expect(normal).not.toContain('cm-fontWeight-extrabold')
  })

  it('renders node props passed as same-named slots', () => {
    const markup = render(
      PageHeader,
      {},
      {
        title: () => ['Slot title'],
        actions: () => [h('button', { 'data-actions': '' })],
      },
    )
    expect(markup).toContain('Slot title')
    expect(markup).toContain('data-actions=""')
  })

  it('sets data-mol-id and forwards className', () => {
    const markup = render(PageHeader, { title: 'T', dataMolId: 'ph-x', className: 'ph-cls' })
    expect(markup).toContain('data-mol-id="ph-x"')
    expect(markup).toContain('ph-cls')
  })

  it('renders children directly without requiring title', () => {
    const markup = render(
      PageHeader,
      { className: 'custom-ph' },
      { default: () => [h('div', { 'data-composed': '' }, 'Custom header')] },
    )
    expect(markup).toContain('custom-ph')
    expect(markup).toContain('data-composed=""')
    expect(markup).not.toContain('<h1')
  })

  it('renders compound sub-components with children and className', () => {
    expect(
      render(PageHeaderRow, { className: 'r-cls', dataMolId: 'ph-r' }, { default: () => ['Row'] }),
    ).toContain('r-cls')
    expect(
      render(
        PageHeaderHeading,
        { className: 'h-cls', dataMolId: 'ph-h' },
        { default: () => ['Head'] },
      ),
    ).toContain('h-cls')
    const title = render(
      PageHeaderTitle,
      { emphasis: 'extrabold', className: 't-cls', dataMolId: 'ph-t' },
      { default: () => ['Projects'] },
    )
    expect(title).toContain('t-cls')
    expect(title).toContain('cm-fontWeight-extrabold')
    expect(
      render(
        PageHeaderSubtitle,
        { className: 's-cls', dataMolId: 'ph-s' },
        { default: () => ['Sub'] },
      ),
    ).toContain('s-cls')
    expect(
      render(
        PageHeaderActions,
        { className: 'a-cls', dataMolId: 'ph-a' },
        { default: () => ['Act'] },
      ),
    ).toContain('a-cls')
    expect(
      render(
        PageHeaderMeta,
        { className: 'm-cls', dataMolId: 'ph-m' },
        { default: () => ['Meta'] },
      ),
    ).toContain('m-cls')
  })
})
