// @vitest-environment jsdom
import type { ReactNode } from 'react'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'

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
        if (['bgScrim', 'textOnTone', 'flex1'].includes(token)) return token
        return (..._args: unknown[]) => token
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
  ...(await importOriginal<Record<string, unknown>>()),
  Button: ({
    children,
    ['aria-label']: ariaLabel,
  }: {
    children?: ReactNode
    'aria-label'?: string
  }) => createElement('button', { 'data-button': '', 'aria-label': ariaLabel }, children),
}))

const { VideoPlayer } = await import('../VideoPlayer.js')

const html = (el: Parameters<typeof renderToStaticMarkup>[0]): string => renderToStaticMarkup(el)

// Media-element effects don't fire under SSR — these cover the initial chrome.
describe('VideoPlayer', () => {
  it('renders a <video> with the src and poster', () => {
    const markup = html(createElement(VideoPlayer, { src: 'clip.mp4', poster: 'poster.jpg' }))
    expect(markup).toContain('<video')
    expect(markup).toContain('src="clip.mp4"')
    expect(markup).toContain('poster="poster.jpg"')
  })

  it('renders a captions track when captionsSrc is supplied', () => {
    const markup = html(
      createElement(VideoPlayer, { src: 's', captionsSrc: 'caps.vtt', captionsLang: 'fr' }),
    )
    expect(markup).toContain('<track')
    expect(markup).toContain('src="caps.vtt"')
    expect(markup).toContain('srcLang="fr"')
    expect(markup).toContain('label="Captions"')
  })

  it('renders a captions track without a captionsSrc, named through i18n', () => {
    const markup = html(createElement(VideoPlayer, { src: 's' }))
    expect(markup).toContain('<track')
    expect(markup).toContain('kind="captions"')
    expect(markup).toContain('srcLang="en"')
    expect(markup).toContain('label="Captions"')
  })

  it('names the captions track through captionsLabel', () => {
    const markup = html(
      createElement(VideoPlayer, { src: 's', captionsSrc: 'caps.vtt', captionsLabel: 'English' }),
    )
    expect(markup).toContain('label="English"')
  })

  it('shows the play glyph and a 0:00 / 0:00 time display initially', () => {
    const markup = html(createElement(VideoPlayer, { src: 's' }))
    expect(markup).toContain('▶')
    expect(markup).toContain('0:00 / 0:00')
  })

  it('renders the seek range input with its aria-label', () => {
    const markup = html(createElement(VideoPlayer, { src: 's' }))
    expect(markup).toContain('type="range"')
    expect(markup).toContain('aria-label="Seek"')
  })

  it('renders the mute and fullscreen control buttons', () => {
    const markup = html(createElement(VideoPlayer, { src: 's' }))
    expect(markup).toContain('aria-label="Mute"')
    expect(markup).toContain('aria-label="Fullscreen"')
    expect(markup).toContain('🔊')
  })

  it('shows the muted glyph when defaultMuted is set', () => {
    const markup = html(createElement(VideoPlayer, { src: 's', defaultMuted: true }))
    expect(markup).toContain('🔇')
  })

  it('forwards className', () => {
    const markup = html(createElement(VideoPlayer, { src: 's', className: 'vp-cls' }))
    expect(markup).toContain('vp-cls')
  })

  it('renders children and merges className', () => {
    const markup = html(
      createElement(
        VideoPlayer,
        { src: 's', className: 'custom-vp' },
        createElement('span', { 'data-extra': '' }, 'Chapter 1'),
      ),
    )
    expect(markup).toContain('custom-vp')
    expect(markup).toContain('Chapter 1')
  })

  it('clamps negative and non-finite media times to 0:00', () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)
    try {
      act(() => {
        root.render(createElement(VideoPlayer, { src: 's' }))
      })
      const video = host.querySelector('video')
      if (!video) throw new Error('expected <video>')
      Object.defineProperty(video, 'duration', {
        configurable: true,
        value: Number.POSITIVE_INFINITY,
      })
      Object.defineProperty(video, 'currentTime', { configurable: true, value: -5 })
      act(() => {
        video.dispatchEvent(new Event('loadedmetadata'))
        video.dispatchEvent(new Event('timeupdate'))
      })
      expect(host.textContent).toContain('0:00 / 0:00')
      expect(host.textContent).not.toContain('-1:')
      expect(host.textContent).not.toContain('NaN')
      expect(host.textContent).not.toContain('Infinity')
    } finally {
      act(() => {
        root.unmount()
      })
      host.remove()
      vi.unstubAllGlobals()
    }
  })
})
