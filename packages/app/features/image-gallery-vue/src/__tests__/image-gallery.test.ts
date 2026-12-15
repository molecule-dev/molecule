// @vitest-environment jsdom
/**
 * Unit tests for the Vue `ImageGallery` — a port of
 * `@molecule/app-image-gallery-react/src/__tests__/image-gallery.test.tsx`:
 * the same behavioral assertions, rendered with Vue in jsdom and asserted on
 * the markup the component produces.
 *
 * @module
 */

import { afterEach, describe, expect, it, vi } from 'vitest'

// A Proxy ClassMap that echoes each accessed member name back as its token, so
// tests can assert *which* cm.* member a class came from (e.g. `cm-stack`,
// `cm-grid`) without naming the class of any styling library: the prefix keeps
// a member whose name is also a class (`cm-flex`) apart from it — the same mock
// the React tests use. It also records every token it handed out: a class in
// the markup that is not one of them was written by the component itself.
// `grid` echoes the resolved column count (`cm-grid-cols-N`), the way the real
// bond's `grid` resolver reads `cols`.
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
        if (prop === 'grid') {
          return (opts?: { cols?: number }) => `cm-grid-cols-${opts?.cols ?? 1}`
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

import { ImageGallery } from '../ImageGallery.js'
import type { ImageGalleryProps } from '../types.js'

afterEach(() => {
  document.body.innerHTML = ''
})

/**
 * Renders an {@link ImageGallery} and returns the markup it produced.
 *
 * @param props - The gallery props.
 * @param slots - Optional slots.
 * @returns The rendered markup.
 */
const render = (props: ImageGalleryProps, slots?: Record<string, () => VNodeChild[]>): string => {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const app = createApp(defineComponent({ render: () => h(ImageGallery, props, slots) }))
  app.mount(host)
  const markup = host.innerHTML
  app.unmount()
  host.remove()
  return markup
}

const images = ['/a.jpg', '/b.jpg', '/c.jpg', '/d.jpg', '/e.jpg', '/f.jpg']

describe('ImageGallery', () => {
  it('renders nothing when there are no images', () => {
    // React renders the empty string; Vue leaves a position marker comment
    // where the null branch would be, so it is dropped before comparing.
    expect(render({ images: [] }).replaceAll('<!---->', '')).toBe('')
  })

  it('renders the main image (first by default)', () => {
    const markup = render({ images: ['/only.jpg'] })
    expect(markup).toContain('src="/only.jpg"')
  })

  it('renders thumbnails when there is more than one image', () => {
    const markup = render({ images: images.slice(0, 3) })
    expect(markup.match(/<button/g) ?? []).toHaveLength(3)
  })

  it('marks the selected thumbnail with aria-current', () => {
    const markup = render({ images: images.slice(0, 3) })
    expect(markup.match(/aria-current="true"/g) ?? []).toHaveLength(1)
  })

  it('summarises images beyond maxThumbnails as a "+N" chip', () => {
    const markup = render({ images, maxThumbnails: 4 })
    expect(markup).toContain('+2')
  })

  it('renders every thumbnail when maxThumbnails is greater than 4', () => {
    // The old `cols: maxThumbnails as 4` cast lied about the column count and
    // broke the grid past 4. All six thumbnails must still render as buttons.
    const markup = render({ images, maxThumbnails: 6 })
    expect(markup.match(/<button/g) ?? []).toHaveLength(6)
    expect(markup).toContain('cm-grid-cols-6')
  })

  it('emits the 4-column grid token for the default maxThumbnails', () => {
    const markup = render({ images: images.slice(0, 4) })
    expect(markup).toContain('cm-grid-cols-4')
  })

  it('clamps an unsupported column count to a supported one (never 8 columns)', () => {
    const many = Array.from({ length: 8 }, (_v, i) => `/img-${i}.jpg`)
    const markup = render({ images: many, maxThumbnails: 8 })
    // 8 is not a ClassMap grid column count → snapped down to the supported 6.
    expect(markup).toContain('cm-grid-cols-6')
    expect(markup).not.toContain('cm-grid-cols-8')
    // All eight thumbnails still render (they wrap onto a second row).
    expect(markup.match(/<button/g) ?? []).toHaveLength(8)
  })

  it('snaps a very large column count to the top supported value (12 columns)', () => {
    const many = Array.from({ length: 20 }, (_v, i) => `/img-${i}.jpg`)
    const markup = render({ images: many, maxThumbnails: 20 })
    expect(markup).toContain('cm-grid-cols-12')
    expect(markup.match(/<button/g) ?? []).toHaveLength(20)
  })

  it('honours a controlled selectedIndex', () => {
    const markup = render({ images: images.slice(0, 3), selectedIndex: 2 })
    // main image becomes the third one
    expect(markup).toContain('src="/c.jpg"')
  })

  it('uses supplied alt text, falling back to "Image N"', () => {
    const markup = render({ images: ['/a.jpg'], alts: ['A scenic photo'] })
    expect(markup).toContain('alt="A scenic photo"')
    const fallback = render({ images: ['/a.jpg'] })
    expect(fallback).toContain('alt="Image 1"')
  })

  it('forwards className', () => {
    const markup = render({ images: ['/a.jpg'], className: 'ig-cls' })
    expect(markup).toContain('ig-cls')
  })

  it('renders children inside the gallery', () => {
    const viaSlot = render(
      { images: ['/a.jpg'] },
      { default: () => [h('span', { 'data-child': '' }, 'Caption')] },
    )
    expect(viaSlot).toContain('data-child=""')
    expect(viaSlot).toContain('Caption')
    const viaProp = render({
      images: ['/a.jpg'],
      children: h('span', { 'data-child': '' }, 'PropCaption'),
    })
    expect(viaProp).toContain('PropCaption')
  })
})
