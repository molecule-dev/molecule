import type { ReactNode } from 'react'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'

// A Proxy ClassMap that echoes each accessed member name back as its token, so
// tests can assert *which* cm.* member a class came from (e.g. `cm-position`)
// without naming the class of any styling library: the prefix keeps a member
// whose name is also a class (`cm-flex`) apart from it. It also records every
// token it handed out: a class in the markup that is not one of them was
// written by the component itself.
const given = vi.hoisted(() => new Set<string>())
/** The ClassMap members the component reads as a class, without a call. */
const CLASS_MEMBERS = vi.hoisted(() => new Set(['touchTargetCompact', 'cursorPointer']))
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
        given.add(token)
        return CLASS_MEMBERS.has(String(prop)) ? token : (..._args: unknown[]) => token
      },
    }
    return new Proxy({}, handler)
  },
}))

vi.mock('@molecule/app-react', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useTranslation: () => ({
    // Interpolates `{{name}}` placeholders the way the real translator does,
    // so a label built from values is asserted as the user would read it.
    t: (
      _key: string,
      values?: Record<string, unknown>,
      opts?: { defaultValue?: string },
    ): string => {
      let s = opts?.defaultValue ?? _key
      if (values) {
        for (const [k, v] of Object.entries(values)) s = s.replaceAll(`{{${k}}}`, String(v))
      }
      return s
    },
  }),
}))

vi.mock('@molecule/app-ui-react', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  // Forward `style` (and `className`) exactly as the real `<Button>` does, so
  // arrow positioning is observable in the rendered markup.
  Button: ({
    children,
    style,
    className,
    ['aria-label']: ariaLabel,
  }: {
    children?: ReactNode
    style?: Record<string, unknown>
    className?: string
    'aria-label'?: string
  }) =>
    createElement(
      'button',
      { 'data-button': '', 'aria-label': ariaLabel, style, className },
      children,
    ),
}))

const { Carousel } = await import('../Carousel.js')

const html = (el: Parameters<typeof renderToStaticMarkup>[0]): string => renderToStaticMarkup(el)

const slides = (n: number): ReturnType<typeof createElement>[] =>
  Array.from({ length: n }, (_, i) => createElement('div', { 'data-slide': i }, `slide-${i}`))

describe('Carousel', () => {
  it('renders nothing when there are no slides', () => {
    expect(html(createElement(Carousel, { children: [] }))).toBe('')
  })

  it('renders every slide', () => {
    const markup = html(createElement(Carousel, { children: slides(3) }))
    expect(markup).toContain('slide-0')
    expect(markup).toContain('slide-1')
    expect(markup).toContain('slide-2')
  })

  it('marks non-active slides aria-hidden', () => {
    const markup = html(createElement(Carousel, { children: slides(3) }))
    // slides 1 and 2 hidden, slide 0 active. Scoped to the slide wrappers so
    // decorative `aria-hidden` elsewhere (the dot glyphs) cannot skew the count.
    expect(markup.split('data-mol-id="carousel-slide" aria-hidden="true"').length - 1).toBe(2)
  })

  it('renders prev/next arrows when showArrows and there is more than one slide', () => {
    const markup = html(createElement(Carousel, { children: slides(3) }))
    expect(markup).toContain('aria-label="Previous"')
    expect(markup).toContain('aria-label="Next"')
  })

  it('pins the prev arrow left and the next arrow right, both vertically centered', () => {
    // Regression: both arrows used `cm.position('absolute')` with no offsets,
    // so they stacked at the same spot (top-left).
    const markup = html(createElement(Carousel, { children: slides(3) }))
    const firstClose = markup.indexOf('</button>')
    const rest = markup.slice(firstClose + '</button>'.length)
    const prev = markup.slice(0, firstClose)
    const next = rest.slice(0, rest.indexOf('</button>'))

    expect(prev).toContain('aria-label="Previous"')
    expect(prev).toContain('left:8px')
    expect(prev).not.toContain('right:8px')

    expect(next).toContain('aria-label="Next"')
    expect(next).toContain('right:8px')
    expect(next).not.toContain('left:8px')

    // Both arrows are vertically centered (offset + translate), not stacked.
    expect((markup.match(/top:50%/g) ?? []).length).toBe(2)
    expect((markup.match(/translateY\(-50%\)/g) ?? []).length).toBe(2)
  })

  it('omits the arrows when showArrows is false', () => {
    const markup = html(createElement(Carousel, { children: slides(3), showArrows: false }))
    expect(markup).not.toContain('aria-label="Previous"')
  })

  it('omits the arrows for a single slide', () => {
    const markup = html(createElement(Carousel, { children: slides(1) }))
    expect(markup).not.toContain('aria-label="Next"')
  })

  it('renders the dot strip with aria-current on the active slide', () => {
    const markup = html(createElement(Carousel, { children: slides(3) }))
    expect(markup).toContain('aria-label="Go to slide 1"')
    expect(markup).toContain('aria-current="true"')
  })

  it('omits the dot strip when showDots is false', () => {
    const markup = html(createElement(Carousel, { children: slides(3), showDots: false }))
    expect(markup).not.toContain('Go to slide')
  })

  it('honours a controlled index', () => {
    const markup = html(createElement(Carousel, { children: slides(3), index: 2 }))
    // dot 3 (index 2) is current
    expect(markup).toContain('aria-label="Go to slide 3" aria-current="true"')
  })

  it('forwards className', () => {
    const markup = html(createElement(Carousel, { children: slides(2), className: 'car-cls' }))
    expect(markup).toContain('car-cls')
  })
})
