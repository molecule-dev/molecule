// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { createElement, type MouseEvent, type ReactNode, StrictMode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { unbond } from '@molecule/app-bond'
import { setClassMap } from '@molecule/app-ui'
import { classMap } from '@molecule/app-ui-tailwind'
import {
  createNativePlayer,
  createNativeVideoProvider,
  setProvider as setBrowserProvider,
} from '@molecule/app-video/browser'
import {
  type NativeVideoProvider,
  type PlayerEvent,
  type PlayerState,
  setProvider,
} from '@molecule/app-video/native'

import { VideoPlayer } from '../native.js'

interface HostProps {
  children?: ReactNode
  className?: string
  disabled?: boolean
  accessibilityElementsHidden?: boolean
  accessibilityLabel?: string
  accessibilityLanguage?: string
  id?: string
  role?: string
  testID?: string
  'aria-label'?: string
  'aria-hidden'?: boolean
  'aria-live'?: 'off' | 'polite' | 'assertive'
  onPress?: (event: MouseEvent<HTMLButtonElement>) => void
}

function attributes(props: HostProps) {
  return {
    id: props.id,
    role: props.role,
    className: props.className,
    lang: props.accessibilityLanguage,
    'data-testid': props.testID,
    'aria-label': props['aria-label'] ?? props.accessibilityLabel,
    'aria-hidden': props['aria-hidden'] ?? props.accessibilityElementsHidden,
    'aria-live': props['aria-live'],
  }
}

vi.mock('react-native', () => ({
  Platform: { OS: 'android', select: ({ default: value }: { default: unknown }) => value },
  StyleSheet: { create: (styles: object) => styles },
  Image: ({ source }: { source: { uri: string } }) =>
    createElement('img', { src: source.uri, alt: '' }),
  Modal: ({ children, onRequestClose }: { children?: ReactNode; onRequestClose: () => void }) =>
    createElement(
      'div',
      {
        role: 'dialog',
        onKeyDown: (event) => {
          if (event.key === 'Escape') onRequestClose()
        },
      },
      children,
    ),
  StatusBar: () => null,
  Pressable: (props: HostProps) =>
    createElement(
      'button',
      { ...attributes(props), type: 'button', disabled: props.disabled, onClick: props.onPress },
      props.children,
    ),
  Text: (props: HostProps) => createElement('span', attributes(props), props.children),
  View: (props: HostProps) => createElement('div', attributes(props), props.children),
}))
vi.mock('react-native-svg', () => ({ Svg: () => null }))
vi.mock('react-native-url-polyfill', () => ({ URL }))
vi.mock('react-native-safe-area-context', async () => {
  const { createContext } = await import('react')
  return { SafeAreaInsetsContext: createContext(null) }
})
vi.mock('@react-native-community/slider', () => ({
  default: (
    props: HostProps & {
      value: number
      minimumValue: number
      maximumValue: number
      step: number
      onValueChange: (position: number) => void
      onSlidingStart: (position: number) => void
      onSlidingComplete: (position: number) => void
    },
  ) =>
    createElement('input', {
      ...attributes(props),
      type: 'range',
      min: props.minimumValue,
      max: props.maximumValue,
      step: props.step,
      defaultValue: props.value,
      disabled: props.disabled,
      onChange: (event: React.ChangeEvent<HTMLInputElement>) =>
        props.onValueChange(event.currentTarget.valueAsNumber),
      onMouseDown: (event: MouseEvent<HTMLInputElement>) =>
        props.onSlidingStart(event.currentTarget.valueAsNumber),
      onMouseUp: (event: MouseEvent<HTMLInputElement>) =>
        props.onSlidingComplete(event.currentTarget.valueAsNumber),
    }),
}))

const SOURCE = 'https://example.test/clip.mp4'
const NEXT = 'https://example.test/next.mp4'
const CAPTIONS = 'https://example.test/clip.vtt'
type TestVideoProvider = NativeVideoProvider<ReturnType<typeof makePlayer>>
const createPlayer = vi.fn<TestVideoProvider['createPlayer']>()

function makePlayer(muted = false) {
  const browser = createNativePlayer({ container: document.createElement('div'), sources: [] })
  const mediaEvents = new Map<PlayerEvent, Set<(data: unknown) => void>>()
  const state = { ...browser.getState(), muted, currentTime: 0, duration: 0, playing: false }
  const update = (event: PlayerEvent, values: Partial<PlayerState> = {}): void => {
    Object.assign(state, values)
    mediaEvents.get(event)?.forEach((listener) => listener(null))
  }
  return {
    ...browser,
    testID: 'bond-video-view',
    play: vi.fn(async () => update('play', { playing: true })),
    togglePlay: vi.fn(() =>
      state.playing ? update('pause', { playing: false }) : update('play', { playing: true }),
    ),
    toggleMute: vi.fn(() => update('volumechange', { muted: !state.muted })),
    seek: vi.fn((currentTime: number) => update('timeupdate', { currentTime })),
    destroy: vi.fn(),
    getState: () => ({ ...state }),
    on: (event: PlayerEvent, listener: (data: unknown) => void) => {
      const listeners = mediaEvents.get(event) ?? new Set()
      listeners.add(listener)
      mediaEvents.set(event, listeners)
      return () => {
        listeners.delete(listener)
      }
    },
    update,
  }
}

function alternateProvider(create: TestVideoProvider['createPlayer']): TestVideoProvider {
  return {
    createPlayer: create,
    View: ({ session }) => createElement('div', { 'data-testid': session.testID }),
    getName: () => 'alternate-device-video',
    isLoaded: () => true,
    getSupportedFormats: () => ['video/mp4'],
    supportsHls: () => false,
    supportsDash: () => false,
  }
}

let player: ReturnType<typeof makePlayer>
beforeEach(() => {
  createPlayer.mockReset()
  player = makePlayer()
  createPlayer.mockReturnValue(player)
  setProvider(alternateProvider(createPlayer))
  setClassMap(classMap)
})
afterEach(() => {
  cleanup()
  unbond('video-native')
  unbond('video')
  vi.unstubAllGlobals()
})

function press(label: string): void {
  fireEvent.click(screen.getByRole('button', { name: label }))
}

it('mounts an alternate provider view and routes play, pause, and mute through it', async () => {
  const play = vi.fn()
  const pause = vi.fn()
  const { container } = render(<VideoPlayer src={SOURCE} onPlay={play} onPause={pause} />)
  await screen.findByTestId('bond-video-view')
  expect(container.querySelector('video')).toBeNull()
  expect(createPlayer).toHaveBeenCalledExactlyOnceWith({
    sources: [{ src: SOURCE }],
    controls: false,
    muted: false,
  })
  press('Play')
  expect(play).toHaveBeenCalledOnce()
  press('Mute')
  expect(player.toggleMute).toHaveBeenCalledOnce()
  expect(screen.getByRole('button', { name: 'Unmute' })).toBeDefined()
  press('Pause')
  expect(pause).toHaveBeenCalledOnce()
  expect(player.togglePlay).toHaveBeenCalledTimes(2)
})

it('displays metadata and seeks in seconds using the native range control', async () => {
  render(<VideoPlayer src={SOURCE} />)
  await screen.findByTestId('bond-video-view')
  act(() => player.update('loadedmetadata', { duration: 125, aspectRatio: 4 / 3 }))
  expect(screen.getByText('0:00 / 2:05')).toBeDefined()
  const seek = within(screen.getByRole('slider', { name: 'Seek' })).getByRole('slider', {
    hidden: true,
  })
  fireEvent.mouseDown(seek)
  fireEvent.change(seek, { target: { value: '616' } })
  fireEvent.mouseUp(seek)
  expect(player.seek).toHaveBeenLastCalledWith(61.5)
  expect(screen.getByText('1:01 / 2:05')).toBeDefined()
})

it('starts muted and autoplays once after Strict Mode replays the effect', async () => {
  const first = makePlayer(true)
  player = makePlayer(true)
  createPlayer.mockReturnValueOnce(first).mockReturnValue(player)
  const onPlay = vi.fn()
  render(
    <StrictMode>
      <VideoPlayer src={SOURCE} autoPlay onPlay={onPlay} />
    </StrictMode>,
  )
  await screen.findByTestId('bond-video-view')
  expect(first.destroy).toHaveBeenCalledOnce()
  expect(first.play).not.toHaveBeenCalled()
  expect(createPlayer).toHaveBeenLastCalledWith({
    sources: [{ src: SOURCE }],
    controls: false,
    muted: true,
  })
  expect(player.play).toHaveBeenCalledOnce()
  expect(onPlay).toHaveBeenCalledOnce()
})

it('applies late autoplay and uses the most recent end callback', async () => {
  const firstEnd = vi.fn()
  const nextEnd = vi.fn()
  const view = render(<VideoPlayer src={SOURCE} onEnded={firstEnd} />)
  await screen.findByTestId('bond-video-view')
  view.rerender(<VideoPlayer src={SOURCE} autoPlay onEnded={nextEnd} />)
  expect(player.play).toHaveBeenCalledOnce()
  act(() => player.update('ended', { playing: false }))
  expect(screen.getByRole('button', { name: 'Play' })).toBeDefined()
  expect(firstEnd).not.toHaveBeenCalled()
  expect(nextEnd).toHaveBeenCalledOnce()
  expect(createPlayer).toHaveBeenCalledOnce()
})

it('releases a replaced source and ignores its late events', async () => {
  const onEnded = vi.fn()
  const view = render(<VideoPlayer src={SOURCE} onEnded={onEnded} />)
  await screen.findByTestId('bond-video-view')
  press('Mute')
  const replacement = makePlayer(true)
  createPlayer.mockReturnValue(replacement)
  await act(async () => view.rerender(<VideoPlayer src={NEXT} onEnded={onEnded} />))
  expect(player.destroy).toHaveBeenCalledOnce()
  expect(createPlayer).toHaveBeenLastCalledWith({
    sources: [{ src: NEXT }],
    controls: false,
    muted: true,
  })
  act(() => player.update('ended', { currentTime: 45 }))
  expect(onEnded).not.toHaveBeenCalled()
  expect(screen.getByText('0:00 / 0:00')).toBeDefined()
  view.unmount()
  expect(replacement.destroy).toHaveBeenCalledOnce()
})

it('discards a provider that resolves after its source was replaced', async () => {
  let resolvePlayer: (value: ReturnType<typeof makePlayer>) => void = () => undefined
  createPlayer.mockReturnValueOnce(
    new Promise((resolve) => {
      resolvePlayer = resolve
    }),
  )
  const view = render(<VideoPlayer src={SOURCE} />)
  const replacement = makePlayer()
  createPlayer.mockReturnValue(replacement)
  view.rerender(<VideoPlayer src={NEXT} />)
  await screen.findByTestId('bond-video-view')
  await act(async () => resolvePlayer(player))
  expect(player.destroy).toHaveBeenCalledOnce()
  expect(replacement.destroy).not.toHaveBeenCalled()
  expect(screen.getAllByTestId('bond-video-view')).toHaveLength(1)
})

it('shows and clears the poster when the first frame is painted', async () => {
  render(<VideoPlayer src={SOURCE} poster="poster.jpg" />)
  await screen.findByTestId('bond-video-view')
  expect(screen.getByAltText('').getAttribute('src')).toBe('poster.jpg')
  act(() => player.update('loadeddata'))
  expect(screen.queryByAltText('')).toBeNull()
})

it('keeps one device view and language-tagged cues while entering and exiting fullscreen', async () => {
  const request = vi
    .fn()
    .mockResolvedValue(new Response('WEBVTT\n\n00:01.000 --> 00:03.000\nBonjour'))
  vi.stubGlobal('fetch', request)
  render(<VideoPlayer src={SOURCE} captionsSrc={CAPTIONS} captionsLang="fr-CA" />)
  await screen.findByTestId('bond-video-view')
  act(() => player.update('timeupdate', { currentTime: 1.5, duration: 30 }))
  const caption = await screen.findByText('Bonjour')
  expect(caption.getAttribute('lang')).toBe('fr-CA')
  expect(caption.getAttribute('aria-live')).toBe('polite')
  press('Fullscreen')
  const fullscreen = screen.getByRole('dialog')
  expect(within(fullscreen).getByText('Bonjour')).toBeDefined()
  expect(screen.getAllByTestId('bond-video-view')).toHaveLength(1)
  expect(createPlayer).toHaveBeenCalledOnce()
  act(() => player.update('timeupdate', { currentTime: 3 }))
  expect(screen.queryByText('Bonjour')).toBeNull()
  fireEvent.keyDown(fullscreen, { key: 'Escape' })
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(screen.getAllByTestId('bond-video-view')).toHaveLength(1)
})

it('names the Expo bond and setup call when a native provider is absent', () => {
  unbond('video-native')
  setBrowserProvider(createNativeVideoProvider())
  expect(() => renderToStaticMarkup(<VideoPlayer src={SOURCE} />)).toThrowError(
    /setupProviders\(\).*@molecule\/app-video-expo.*setProvider/,
  )
})
