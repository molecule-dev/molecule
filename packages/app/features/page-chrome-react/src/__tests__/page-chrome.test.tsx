import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'

// A Proxy ClassMap that gives each accessed member a `cm-` token, so tests can
// assert *which* cm.* member a class came from (`cm-sp`, `cm-stack`) without
// naming the class of any styling library. `fontWeight` / `textSize` name their
// argument (`cm-fontWeight-extrabold`, `cm-textSize-4xl`), so the emphasis
// assertions are meaningful: that token can only appear when the code calls
// `cm.fontWeight('extrabold')` / `cm.textSize('4xl')`. It also records every
// token it handed out: a class in the markup that is not one of them was
// written by the component itself, which `ownClasses` finds.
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

const html = (el: Parameters<typeof renderToStaticMarkup>[0]): string => renderToStaticMarkup(el)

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

describe('HeroSection', () => {
  it('renders the title inside an <h1>', () => {
    const markup = html(createElement(HeroSection, { title: 'Welcome' }))
    expect(markup).toContain('<h1')
    expect(markup).toContain('Welcome')
  })

  it('renders the eyebrow when present and omits it otherwise', () => {
    expect(html(createElement(HeroSection, { title: 'T', eyebrow: 'NEW' }))).toContain('NEW')
    expect(html(createElement(HeroSection, { title: 'T' }))).not.toContain('NEW')
  })

  it('renders the description when present and omits it otherwise', () => {
    expect(html(createElement(HeroSection, { title: 'T', description: 'desc-x' }))).toContain(
      'desc-x',
    )
    expect(html(createElement(HeroSection, { title: 'T' }))).not.toContain('<p')
  })

  it('renders the primary and secondary action slots', () => {
    const markup = html(
      createElement(HeroSection, {
        title: 'T',
        primaryAction: createElement('button', { 'data-primary': '' }),
        secondaryAction: createElement('button', { 'data-secondary': '' }),
      }),
    )
    expect(markup).toContain('data-primary=""')
    expect(markup).toContain('data-secondary=""')
  })

  it('renders the media slot when present and omits it otherwise', () => {
    const withMedia = html(
      createElement(HeroSection, { title: 'T', media: createElement('img', { 'data-media': '' }) }),
    )
    expect(withMedia).toContain('data-media=""')
    expect(html(createElement(HeroSection, { title: 'T' }))).not.toContain('data-media')
  })

  it('sets data-mol-id and forwards className', () => {
    const markup = html(
      createElement(HeroSection, { title: 'T', dataMolId: 'hero-x', className: 'hero-cls' }),
    )
    expect(markup).toContain('data-mol-id="hero-x"')
    expect(markup).toContain('hero-cls')
  })

  it('renders children directly without requiring title', () => {
    const markup = html(
      createElement(
        HeroSection,
        { className: 'custom-hero' },
        createElement('div', { 'data-composed': '' }, 'Custom hero'),
      ),
    )
    expect(markup).toContain('custom-hero')
    expect(markup).toContain('data-composed=""')
    expect(markup).not.toContain('<h1')
  })

  it('renders compound sub-components with children and className', () => {
    expect(
      html(
        createElement(
          HeroSectionContent,
          { align: 'center', className: 'c-cls', dataMolId: 'hs-c' },
          'Col',
        ),
      ),
    ).toContain('c-cls')
    expect(
      html(createElement(HeroSectionEyebrow, { className: 'e-cls', dataMolId: 'hs-e' }, 'NEW')),
    ).toContain('e-cls')
    expect(
      html(createElement(HeroSectionTitle, { className: 't-cls', dataMolId: 'hs-t' }, 'Headline')),
    ).toContain('t-cls')
    expect(
      html(
        createElement(
          HeroSectionDescription,
          { className: 'd-cls', dataMolId: 'hs-d' },
          'Ship faster',
        ),
      ),
    ).toContain('d-cls')
    expect(
      html(createElement(HeroSectionActions, { className: 'a-cls', dataMolId: 'hs-a' }, 'Go')),
    ).toContain('a-cls')
    expect(
      html(createElement(HeroSectionMedia, { className: 'm-cls', dataMolId: 'hs-m' }, 'Img')),
    ).toContain('m-cls')
  })
})

describe('PageHeader', () => {
  it('renders the title inside an <h1>', () => {
    const markup = html(createElement(PageHeader, { title: 'Dashboard' }))
    expect(markup).toContain('<h1')
    expect(markup).toContain('Dashboard')
  })

  it('renders the subtitle when present and omits it otherwise', () => {
    expect(html(createElement(PageHeader, { title: 'T', subtitle: 'sub-x' }))).toContain('sub-x')
    expect(html(createElement(PageHeader, { title: 'T' }))).not.toContain('<p')
  })

  it('renders the icon, breadcrumbs, actions, and meta slots', () => {
    const markup = html(
      createElement(PageHeader, {
        title: 'T',
        icon: createElement('i', { 'data-icon': '' }),
        breadcrumbs: createElement('nav', { 'data-crumbs': '' }),
        actions: createElement('button', { 'data-actions': '' }),
        meta: createElement('span', { 'data-meta': '' }),
      }),
    )
    expect(markup).toContain('data-icon=""')
    expect(markup).toContain('data-crumbs=""')
    expect(markup).toContain('data-actions=""')
    expect(markup).toContain('data-meta=""')
  })

  it('omits the meta row when meta is absent', () => {
    const markup = html(createElement(PageHeader, { title: 'T' }))
    expect(markup).not.toContain('data-meta')
  })

  // Regression: the extrabold title used to emit raw, never-generated literal
  // classes for its size and weight. Both now route through `cm.textSize` /
  // `cm.fontWeight`, and no class outside the ClassMap may appear at all
  // (the `ownClasses` sweep covers the old leftover tracking literal).
  it('emphasis="extrabold" emits the 4xl extrabold weight via cm.fontWeight', () => {
    const extrabold = html(createElement(PageHeader, { title: 'T', emphasis: 'extrabold' }))
    expect(extrabold).toContain('cm-textSize-4xl')
    expect(extrabold).toContain('cm-fontWeight-extrabold')
    expect(ownClasses(extrabold)).toEqual([])
  })

  it('emphasis="normal" (default) emits the 3xl bold weight, never cm-fontWeight-extrabold', () => {
    const normal = html(createElement(PageHeader, { title: 'T' }))
    expect(normal).toContain('cm-textSize-3xl')
    expect(normal).toContain('cm-fontWeight-bold')
    expect(normal).not.toContain('cm-fontWeight-extrabold')
  })

  it('sets data-mol-id and forwards className', () => {
    const markup = html(
      createElement(PageHeader, { title: 'T', dataMolId: 'ph-x', className: 'ph-cls' }),
    )
    expect(markup).toContain('data-mol-id="ph-x"')
    expect(markup).toContain('ph-cls')
  })

  it('renders children directly without requiring title', () => {
    const markup = html(
      createElement(
        PageHeader,
        { className: 'custom-ph' },
        createElement('div', { 'data-composed': '' }, 'Custom header'),
      ),
    )
    expect(markup).toContain('custom-ph')
    expect(markup).toContain('data-composed=""')
    expect(markup).not.toContain('<h1')
  })

  it('renders compound sub-components with children and className', () => {
    expect(
      html(createElement(PageHeaderRow, { className: 'r-cls', dataMolId: 'ph-r' }, 'Row')),
    ).toContain('r-cls')
    expect(
      html(createElement(PageHeaderHeading, { className: 'h-cls', dataMolId: 'ph-h' }, 'Head')),
    ).toContain('h-cls')
    const title = html(
      createElement(
        PageHeaderTitle,
        { emphasis: 'extrabold', className: 't-cls', dataMolId: 'ph-t' },
        'Projects',
      ),
    )
    expect(title).toContain('t-cls')
    expect(title).toContain('cm-fontWeight-extrabold')
    expect(
      html(createElement(PageHeaderSubtitle, { className: 's-cls', dataMolId: 'ph-s' }, 'Sub')),
    ).toContain('s-cls')
    expect(
      html(createElement(PageHeaderActions, { className: 'a-cls', dataMolId: 'ph-a' }, 'Act')),
    ).toContain('a-cls')
    expect(
      html(createElement(PageHeaderMeta, { className: 'm-cls', dataMolId: 'ph-m' }, 'Meta')),
    ).toContain('m-cls')
  })
})
