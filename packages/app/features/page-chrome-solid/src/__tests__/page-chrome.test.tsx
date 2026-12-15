// @vitest-environment jsdom
/**
 * Unit tests for the Solid `PageHeader` and `HeroSection` — a port of
 * `@molecule/app-page-chrome-react/src/__tests__/page-chrome.test.tsx`: the
 * same behavioral assertions, rendered with Solid in jsdom and asserted on the
 * markup the components produce.
 *
 * @module
 */

import type { JSX } from 'solid-js'
import { render } from 'solid-js/web'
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

const {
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
} = await import('../index.js')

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

const disposers: Array<() => void> = []

afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose()
  document.body.innerHTML = ''
})

/** Mount with Solid's browser renderer and dispose after the test. */
function mount(view: () => JSX.Element): HTMLElement {
  const container = document.createElement('div')
  document.body.appendChild(container)
  disposers.push(render(view, container))
  return container
}

describe('HeroSection', () => {
  it('renders the title inside an <h1>', () => {
    const container = mount(() => <HeroSection title="Welcome" />)
    expect(container.innerHTML).toContain('<h1')
    expect(container.innerHTML).toContain('Welcome')
  })

  it('renders the eyebrow when present and omits it otherwise', () => {
    expect(mount(() => <HeroSection title="T" eyebrow="NEW" />).innerHTML).toContain('NEW')
    expect(mount(() => <HeroSection title="T" />).innerHTML).not.toContain('NEW')
  })

  it('renders the description when present and omits it otherwise', () => {
    expect(mount(() => <HeroSection title="T" description="desc-x" />).innerHTML).toContain(
      'desc-x',
    )
    expect(mount(() => <HeroSection title="T" />).innerHTML).not.toContain('<p')
  })

  it('renders the primary and secondary action slots', () => {
    const container = mount(() => (
      <HeroSection
        title="T"
        primaryAction={<button data-primary="" />}
        secondaryAction={<button data-secondary="" />}
      />
    ))
    expect(container.innerHTML).toContain('data-primary=""')
    expect(container.innerHTML).toContain('data-secondary=""')
  })

  it('renders the media slot when present and omits it otherwise', () => {
    const withMedia = mount(() => <HeroSection title="T" media={<img data-media="" />} />)
    expect(withMedia.innerHTML).toContain('data-media=""')
    expect(mount(() => <HeroSection title="T" />).innerHTML).not.toContain('data-media')
  })

  it('sets data-mol-id and forwards className', () => {
    const container = mount(() => <HeroSection title="T" dataMolId="hero-x" className="hero-cls" />)
    expect(container.innerHTML).toContain('data-mol-id="hero-x"')
    expect(container.innerHTML).toContain('hero-cls')
  })

  it('renders children directly without requiring title', () => {
    const container = mount(() => (
      <HeroSection className="custom-hero">
        <div data-composed="">Custom hero</div>
      </HeroSection>
    ))
    expect(container.innerHTML).toContain('custom-hero')
    expect(container.innerHTML).toContain('data-composed=""')
    expect(container.innerHTML).not.toContain('<h1')
  })

  it('renders compound sub-components with children and className', () => {
    expect(
      mount(() => (
        <HeroSectionContent align="center" className="c-cls" dataMolId="hs-c">
          Col
        </HeroSectionContent>
      )).innerHTML,
    ).toContain('c-cls')
    expect(
      mount(() => (
        <HeroSectionEyebrow className="e-cls" dataMolId="hs-e">
          NEW
        </HeroSectionEyebrow>
      )).innerHTML,
    ).toContain('e-cls')
    expect(
      mount(() => (
        <HeroSectionTitle className="t-cls" dataMolId="hs-t">
          Headline
        </HeroSectionTitle>
      )).innerHTML,
    ).toContain('t-cls')
    expect(
      mount(() => (
        <HeroSectionDescription className="d-cls" dataMolId="hs-d">
          Ship faster
        </HeroSectionDescription>
      )).innerHTML,
    ).toContain('d-cls')
    expect(
      mount(() => (
        <HeroSectionActions className="a-cls" dataMolId="hs-a">
          Go
        </HeroSectionActions>
      )).innerHTML,
    ).toContain('a-cls')
    expect(
      mount(() => (
        <HeroSectionMedia className="m-cls" dataMolId="hs-m">
          Img
        </HeroSectionMedia>
      )).innerHTML,
    ).toContain('m-cls')
  })
})

describe('PageHeader', () => {
  it('renders the title inside an <h1>', () => {
    const container = mount(() => <PageHeader title="Dashboard" />)
    expect(container.innerHTML).toContain('<h1')
    expect(container.innerHTML).toContain('Dashboard')
  })

  it('renders the subtitle when present and omits it otherwise', () => {
    expect(mount(() => <PageHeader title="T" subtitle="sub-x" />).innerHTML).toContain('sub-x')
    expect(mount(() => <PageHeader title="T" />).innerHTML).not.toContain('<p')
  })

  it('renders the icon, breadcrumbs, actions, and meta slots', () => {
    const container = mount(() => (
      <PageHeader
        title="T"
        icon={<i data-icon="" />}
        breadcrumbs={<nav data-crumbs="" />}
        actions={<button data-actions="" />}
        meta={<span data-meta="" />}
      />
    ))
    expect(container.innerHTML).toContain('data-icon=""')
    expect(container.innerHTML).toContain('data-crumbs=""')
    expect(container.innerHTML).toContain('data-actions=""')
    expect(container.innerHTML).toContain('data-meta=""')
  })

  it('omits the meta row when meta is absent', () => {
    const container = mount(() => <PageHeader title="T" />)
    expect(container.innerHTML).not.toContain('data-meta')
  })

  it('emphasis="extrabold" emits the 4xl extrabold weight via cm.fontWeight', () => {
    const extrabold = mount(() => <PageHeader title="T" emphasis="extrabold" />).innerHTML
    expect(extrabold).toContain('cm-textSize-4xl')
    expect(extrabold).toContain('cm-fontWeight-extrabold')
    // The old raw tracking literal is gone: nothing outside the ClassMap.
    expect(ownClasses(extrabold)).toEqual([])
  })

  it('emphasis="normal" (default) emits the 3xl bold weight, never cm-fontWeight-extrabold', () => {
    const normal = mount(() => <PageHeader title="T" />).innerHTML
    expect(normal).toContain('cm-textSize-3xl')
    expect(normal).toContain('cm-fontWeight-bold')
    expect(normal).not.toContain('cm-fontWeight-extrabold')
  })

  it('sets data-mol-id and forwards className', () => {
    const container = mount(() => <PageHeader title="T" dataMolId="ph-x" className="ph-cls" />)
    expect(container.innerHTML).toContain('data-mol-id="ph-x"')
    expect(container.innerHTML).toContain('ph-cls')
  })

  it('renders children directly without requiring title', () => {
    const container = mount(() => (
      <PageHeader className="custom-ph">
        <div data-composed="">Custom header</div>
      </PageHeader>
    ))
    expect(container.innerHTML).toContain('custom-ph')
    expect(container.innerHTML).toContain('data-composed=""')
    expect(container.innerHTML).not.toContain('<h1')
  })

  it('renders compound sub-components with children and className', () => {
    expect(
      mount(() => (
        <PageHeaderRow className="r-cls" dataMolId="ph-r">
          Row
        </PageHeaderRow>
      )).innerHTML,
    ).toContain('r-cls')
    expect(
      mount(() => (
        <PageHeaderHeading className="h-cls" dataMolId="ph-h">
          Head
        </PageHeaderHeading>
      )).innerHTML,
    ).toContain('h-cls')
    const title = mount(() => (
      <PageHeaderTitle emphasis="extrabold" className="t-cls" dataMolId="ph-t">
        Projects
      </PageHeaderTitle>
    )).innerHTML
    expect(title).toContain('t-cls')
    expect(title).toContain('cm-fontWeight-extrabold')
    expect(
      mount(() => (
        <PageHeaderSubtitle className="s-cls" dataMolId="ph-s">
          Sub
        </PageHeaderSubtitle>
      )).innerHTML,
    ).toContain('s-cls')
    expect(
      mount(() => (
        <PageHeaderActions className="a-cls" dataMolId="ph-a">
          Act
        </PageHeaderActions>
      )).innerHTML,
    ).toContain('a-cls')
    expect(
      mount(() => (
        <PageHeaderMeta className="m-cls" dataMolId="ph-m">
          Meta
        </PageHeaderMeta>
      )).innerHTML,
    ).toContain('m-cls')
  })
})
