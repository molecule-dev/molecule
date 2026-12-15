import type { ReactNode } from 'react'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { setIconSet } from '@molecule/app-icons'
import type * as UI from '@molecule/app-ui-react'

beforeEach(() => setIconSet({ 'x-mark': { paths: [] } }))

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
        return token === 'modal' || token === 'position' || token === 'button' ? () => token : token
      },
    }
    return new Proxy({}, handler)
  },
}))

vi.mock('@molecule/app-react', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useTranslation: () => ({
    t: (_key: string, _values: unknown, opts?: { defaultValue?: string }) =>
      opts?.defaultValue ?? _key,
  }),
}))

vi.mock('@molecule/app-ui-react', async (importOriginal) => ({
  ...(await importOriginal<typeof UI>()),
  Button: ({
    children,
    ['aria-label']: ariaLabel,
  }: {
    children?: ReactNode
    'aria-label'?: string
  }) => createElement('button', { 'data-button': '', 'aria-label': ariaLabel }, children),
}))

const { PhotoLightbox } = await import('../PhotoLightbox.js')

const html = (el: Parameters<typeof renderToStaticMarkup>[0]): string => renderToStaticMarkup(el)

const photos = [
  { src: '/1.jpg', alt: 'first', caption: 'Caption one' },
  { src: '/2.jpg', alt: 'second' },
  { src: '/3.jpg' },
]

describe('PhotoLightbox', () => {
  it('renders nothing when closed', () => {
    expect(html(createElement(PhotoLightbox, { photos, open: false, onClose: () => {} }))).toBe('')
  })

  it('renders nothing when there are no photos', () => {
    expect(html(createElement(PhotoLightbox, { photos: [], open: true, onClose: () => {} }))).toBe(
      '',
    )
  })

  it('renders the active photo and a modal dialog when open', () => {
    const markup = html(createElement(PhotoLightbox, { photos, open: true, onClose: () => {} }))
    expect(markup).toContain('role="dialog"')
    expect(markup).toContain('aria-modal="true"')
    expect(markup).toContain('src="/1.jpg"')
  })

  it('renders children and merges className on the dialog', () => {
    const markup = html(
      createElement(
        PhotoLightbox,
        { photos, open: true, onClose: () => {}, className: 'extra-class' },
        createElement('span', null, 'More details'),
      ),
    )
    expect(markup).toContain('class="modal extra-class"')
    expect(markup).toContain('<span>More details</span>')
    expect(markup.indexOf('More details')).toBeGreaterThan(markup.indexOf('1 / 3'))
  })

  it('respects initialIndex', () => {
    const markup = html(
      createElement(PhotoLightbox, { photos, open: true, onClose: () => {}, initialIndex: 1 }),
    )
    expect(markup).toContain('src="/2.jpg"')
  })

  it('renders the caption when the active photo has one', () => {
    const markup = html(createElement(PhotoLightbox, { photos, open: true, onClose: () => {} }))
    expect(markup).toContain('<figcaption')
    expect(markup).toContain('Caption one')
  })

  it('renders prev/next arrows + a counter for multi-photo galleries', () => {
    const markup = html(createElement(PhotoLightbox, { photos, open: true, onClose: () => {} }))
    expect(markup).toContain('aria-label="Previous"')
    expect(markup).toContain('aria-label="Next"')
    expect(markup).toContain('1 / 3')
    // Figure clears the prev/next arrows, img is centered, and counter stays in normal flow.
    expect(markup).toContain('padding:0 48px')
    expect(markup).toContain('display:block;margin:0 auto;max-width:100%;max-height:75vh')
    expect(markup).toContain('margin-top:8px;text-align:center;font-size:12px')
  })

  it('omits the arrows for a single-photo gallery', () => {
    const markup = html(
      createElement(PhotoLightbox, { photos: [photos[0]], open: true, onClose: () => {} }),
    )
    expect(markup).not.toContain('aria-label="Previous"')
  })

  it('always renders a close button', () => {
    const markup = html(createElement(PhotoLightbox, { photos, open: true, onClose: () => {} }))
    expect(markup).toContain('aria-label="Close"')
    expect(markup).toContain('data-mol-id="modal-close"')
  })

  it('wraps the dialog in a presentation backdrop that closes on its own click', () => {
    const markup = html(createElement(PhotoLightbox, { photos, open: true, onClose: () => {} }))
    expect(markup).toContain('role="presentation"')
    expect(markup.indexOf('role="dialog"')).toBeGreaterThan(markup.indexOf('role="presentation"'))
  })
})
