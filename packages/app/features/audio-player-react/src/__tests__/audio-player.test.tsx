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
        if (prop === 'flex1') return 'flex1'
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

vi.mock('@molecule/app-react', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useTranslation: () => ({
    t: (_key: string, _values: unknown, opts?: { defaultValue?: string }) =>
      opts?.defaultValue ?? _key,
  }),
}))

vi.mock('@molecule/app-ui-react', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  // Mirror the real Button: consume variant/size, forward everything else
  // (aria-label, data-mol-id, onClick, …) onto the <button> like `{...rest}`.
  Button: ({
    children,
    variant: _variant,
    size: _size,
    ...rest
  }: { children?: ReactNode } & Record<string, unknown>) =>
    createElement('button', { 'data-button': '', ...rest }, children),
}))

const {
  AudioPlayer,
  AudioPlayerControls,
  AudioPlayerHeader,
  AudioPlayerSubtitle,
  AudioPlayerTitle,
  AudioPlayerVisualizer,
} = await import('../AudioPlayer.js')

const html = (el: Parameters<typeof renderToStaticMarkup>[0]): string => renderToStaticMarkup(el)

// Media-element effects (timeupdate, play/pause) don't fire under SSR, so
// these tests cover the initial static chrome.
describe('AudioPlayer', () => {
  it('renders an <audio> element carrying the src', () => {
    const markup = html(createElement(AudioPlayer, { src: 'track.mp3' }))
    expect(markup).toContain('<audio')
    expect(markup).toContain('src="track.mp3"')
  })

  it('renders the title and subtitle when present and omits the header otherwise', () => {
    const withHeader = html(
      createElement(AudioPlayer, { src: 's', title: 'Episode 1', subtitle: 'My Podcast' }),
    )
    expect(withHeader).toContain('Episode 1')
    expect(withHeader).toContain('My Podcast')
    const without = html(createElement(AudioPlayer, { src: 's' }))
    expect(without).not.toContain('<header')
  })

  it('renders the visualizer slot', () => {
    const markup = html(
      createElement(AudioPlayer, {
        src: 's',
        visualizer: createElement('canvas', { 'data-viz': '' }),
      }),
    )
    expect(markup).toContain('data-viz=""')
  })

  it('shows the play glyph and a 0:00 / 0:00 time display initially', () => {
    const markup = html(createElement(AudioPlayer, { src: 's' }))
    expect(markup).toContain('▶')
    expect(markup).toContain('0:00 / 0:00')
  })

  it('renders the seek range input with its aria-label', () => {
    const markup = html(createElement(AudioPlayer, { src: 's' }))
    expect(markup).toContain('type="range"')
    expect(markup).toContain('aria-label="Seek"')
  })

  it('shows the unmuted glyph by default and the muted glyph when defaultMuted', () => {
    expect(html(createElement(AudioPlayer, { src: 's' }))).toContain('🔊')
    expect(html(createElement(AudioPlayer, { src: 's', defaultMuted: true }))).toContain('🔇')
  })

  it('gives the play/pause control an accessible name and data-mol-id, and hides the glyph', () => {
    const markup = html(createElement(AudioPlayer, { src: 's' }))
    expect(markup).toContain('data-mol-id="audio-player-toggle"')
    // Idle → the toggle plays, so its accessible name is "Play".
    expect(markup).toContain('aria-label="Play"')
    // The emoji glyph is decorative once the button is labelled.
    expect(markup).toContain('aria-hidden="true"')
  })

  it('gives the mute control an accessible name reflecting state + a data-mol-id', () => {
    const unmuted = html(createElement(AudioPlayer, { src: 's' }))
    expect(unmuted).toContain('data-mol-id="audio-player-mute"')
    expect(unmuted).toContain('aria-label="Mute"')
    const muted = html(createElement(AudioPlayer, { src: 's', defaultMuted: true }))
    expect(muted).toContain('aria-label="Unmute"')
  })

  it('gives the seek control a data-mol-id alongside its aria-label', () => {
    const markup = html(createElement(AudioPlayer, { src: 's' }))
    expect(markup).toContain('data-mol-id="audio-player-seek"')
    expect(markup).toContain('aria-label="Seek"')
  })

  it('forwards className', () => {
    const markup = html(createElement(AudioPlayer, { src: 's', className: 'ap-cls' }))
    expect(markup).toContain('ap-cls')
  })

  it('renders a captions track on the audio element', () => {
    const markup = html(
      createElement(AudioPlayer, {
        src: 's',
        captions: 'captions.vtt',
        captionsLang: 'en',
        captionsLabel: 'English',
      }),
    )
    expect(markup).toContain('<track')
    expect(markup).toContain('kind="captions"')
    expect(markup).toContain('src="captions.vtt"')
    expect(markup).toContain('srcLang="en"')
    expect(markup).toContain('label="English"')
    const caption = markup.match(/<p\b[^>]*data-mol-id="audio-player-captions"[^>]*>/)?.[0]
    expect(caption).toContain('aria-live="polite"')
    expect(caption).toContain('lang="en"')
    expect(caption).not.toContain('aria-label=')
    expect(caption).not.toContain('aria-description=')
  })

  it('labels the captions track through i18n when captionsLabel is absent', () => {
    const markup = html(createElement(AudioPlayer, { src: 's' }))
    expect(markup).toContain('kind="captions"')
    expect(markup).toContain('label="Captions"')
  })

  it('shows a polite caption line only when a captions file is given', () => {
    const withCaptions = html(createElement(AudioPlayer, { src: 's', captions: 'c.vtt' }))
    expect(withCaptions).toMatch(/<p aria-live="polite" data-mol-id="audio-player-captions"/)
    const without = html(createElement(AudioPlayer, { src: 's' }))
    expect(without).not.toContain('audio-player-captions')
  })

  it('clamps negative and non-finite media times to 0:00', () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)
    try {
      act(() => {
        root.render(createElement(AudioPlayer, { src: 's' }))
      })
      const audio = host.querySelector('audio')
      if (!audio) throw new Error('expected <audio>')
      Object.defineProperty(audio, 'duration', {
        configurable: true,
        value: Number.POSITIVE_INFINITY,
      })
      Object.defineProperty(audio, 'currentTime', { configurable: true, value: -5 })
      act(() => {
        audio.dispatchEvent(new Event('loadedmetadata'))
        audio.dispatchEvent(new Event('timeupdate'))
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

  it('renders children without requiring src prop', () => {
    const markup = html(
      createElement(
        AudioPlayer,
        { className: 'ap-custom' },
        createElement('span', { 'data-custom': '' }, 'Show notes'),
      ),
    )
    expect(markup).toContain('ap-custom')
    expect(markup).toContain('Show notes')
    expect(markup).not.toContain('<audio')
  })

  it('renders compound sub-components with children, className, and dataMolId', () => {
    const markup = html(
      createElement(
        AudioPlayer,
        null,
        createElement(
          AudioPlayerHeader,
          { className: 'hdr-cls', dataMolId: 'ap-hdr' },
          createElement(
            AudioPlayerTitle,
            { className: 'title-cls', dataMolId: 'ap-title' },
            'Episode 1',
          ),
          createElement(
            AudioPlayerSubtitle,
            { className: 'sub-cls', dataMolId: 'ap-sub' },
            'My Podcast',
          ),
        ),
        createElement(
          AudioPlayerVisualizer,
          { className: 'viz-cls', dataMolId: 'ap-viz' },
          createElement('canvas', { 'data-viz': '' }),
        ),
        createElement(
          AudioPlayerControls,
          { className: 'ctrl-cls', dataMolId: 'ap-ctrl' },
          '0:00 / 3:15',
        ),
      ),
    )
    expect(markup).toContain('hdr-cls')
    expect(markup).toContain('data-mol-id="ap-hdr"')
    expect(markup).toContain('title-cls')
    expect(markup).toContain('Episode 1')
    expect(markup).toContain('sub-cls')
    expect(markup).toContain('My Podcast')
    expect(markup).toContain('viz-cls')
    expect(markup).toContain('data-viz=""')
    expect(markup).toContain('ctrl-cls')
    expect(markup).toContain('0:00 / 3:15')
  })
})
