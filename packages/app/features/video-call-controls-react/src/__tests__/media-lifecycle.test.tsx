// @vitest-environment jsdom
/**
 * Executable DOM media-lifecycle tests for `@molecule/app-video-call-controls-react`.
 *
 * Verifies the documented WebRTC/LiveKit media wiring around `<ParticipantTile>`
 * and `<VideoCallControls>`: `track.attach(el)` and `track.detach(el)` on mount,
 * track swap, and unmount; muted `<video>` with remote-only `<audio>` playback
 * (never local microphone); autoplay audio recovery via `room.startAudio()`; and
 * `room.removeAllListeners()` + `room.disconnect()` on unmount or navigation
 * while `room.connect()` is still pending.
 *
 * @module
 */

import type { ReactNode } from 'react'
import { act, createElement, useEffect, useRef, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@molecule/app-ui', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getClassMap: () =>
    new Proxy(
      {},
      {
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
      },
    ),
}))

vi.mock('@molecule/app-react', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useTranslation: () => ({
    t: (_key: string, _values?: unknown, opts?: { defaultValue?: string }) =>
      opts?.defaultValue ?? _key,
  }),
}))

vi.mock('@molecule/app-ui-react', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  Button: ({
    children,
    onClick,
    'aria-pressed': ariaPressed,
    'aria-label': ariaLabel,
  }: {
    children?: ReactNode
    onClick?: () => void
    'aria-pressed'?: boolean
    'aria-label'?: string
  }) =>
    createElement(
      'button',
      { type: 'button', onClick, 'aria-pressed': ariaPressed, 'aria-label': ariaLabel },
      children,
    ),
}))

const { ParticipantTile } = await import('../ParticipantTile.js')
const { VideoCallControls } = await import('../VideoCallControls.js')

interface FakeTrack {
  id: string
  attach: ReturnType<typeof vi.fn<(el: HTMLMediaElement) => HTMLMediaElement>>
  detach: ReturnType<typeof vi.fn<(el: HTMLMediaElement) => HTMLMediaElement[]>>
}

function createFakeTrack(id: string): FakeTrack {
  return {
    id,
    attach: vi.fn((el: HTMLMediaElement) => el),
    detach: vi.fn((el: HTMLMediaElement) => [el]),
  }
}

interface FakeRoom {
  canPlaybackAudio: boolean
  connect: ReturnType<typeof vi.fn<(url: string, token: string) => Promise<void>>>
  disconnect: ReturnType<typeof vi.fn<() => void>>
  startAudio: ReturnType<typeof vi.fn<() => Promise<void>>>
  on: ReturnType<typeof vi.fn<(event: string, listener: () => void) => FakeRoom>>
  removeAllListeners: ReturnType<typeof vi.fn<() => FakeRoom>>
  emit: (event: string) => void
  listenerCount: () => number
}

function createFakeRoom(connectImpl?: () => Promise<void>): FakeRoom {
  const listeners = new Map<string, Set<() => void>>()
  const room: FakeRoom = {
    canPlaybackAudio: true,
    connect: vi.fn(async () => {
      if (connectImpl) await connectImpl()
    }),
    disconnect: vi.fn(),
    startAudio: vi.fn(async () => {
      room.canPlaybackAudio = true
      room.emit('audioPlaybackStatusChanged')
    }),
    on: vi.fn((event: string, listener: () => void) => {
      let set = listeners.get(event)
      if (!set) {
        set = new Set()
        listeners.set(event, set)
      }
      set.add(listener)
      return room
    }),
    removeAllListeners: vi.fn(() => {
      listeners.clear()
      return room
    }),
    emit: (event: string) => {
      for (const fn of listeners.get(event) ?? []) fn()
    },
    listenerCount: () => {
      let total = 0
      for (const set of listeners.values()) total += set.size
      return total
    },
  }
  return room
}

function AttachedVideo({ track }: { track: FakeTrack }) {
  const ref = useRef<HTMLVideoElement | null>(null)
  useEffect(() => {
    const el = ref.current
    if (!el) return
    track.attach(el)
    return () => {
      track.detach(el)
    }
  }, [track])
  return createElement('video', { ref, autoPlay: true, playsInline: true, muted: true })
}

function RemoteAudio({ track }: { track: FakeTrack }) {
  const ref = useRef<HTMLAudioElement | null>(null)
  useEffect(() => {
    const el = ref.current
    if (!el) return
    track.attach(el)
    return () => {
      track.detach(el)
    }
  }, [track])
  return createElement('audio', { ref, autoPlay: true })
}

interface CallParticipant {
  id: string
  name: string
  isLocal: boolean
  videoTrack: FakeTrack
  audioTrack: FakeTrack
}

function CallSession({ room, participants }: { room: FakeRoom; participants: CallParticipant[] }) {
  const [canPlaybackAudio, setCanPlaybackAudio] = useState(room.canPlaybackAudio)

  useEffect(() => {
    let active = true
    const onPlaybackChange = () => {
      setCanPlaybackAudio(room.canPlaybackAudio)
    }
    room.on('audioPlaybackStatusChanged', onPlaybackChange)
    void room.connect('wss://livekit.example.com', 'tok-user-1').then(() => {
      if (!active) {
        room.removeAllListeners()
        room.disconnect()
      }
    })
    return () => {
      active = false
      room.removeAllListeners()
      room.disconnect()
    }
  }, [room])

  return createElement(
    'div',
    null,
    ...participants.map((p) =>
      createElement(
        'div',
        { key: p.id, 'data-participant': p.id },
        createElement(ParticipantTile, {
          name: p.name,
          isLocal: p.isLocal,
          audioEnabled: true,
          videoSlot: createElement(AttachedVideo, { track: p.videoTrack }),
        }),
        !p.isLocal ? createElement(RemoteAudio, { track: p.audioTrack }) : null,
      ),
    ),
    createElement(VideoCallControls, {
      audioEnabled: true,
      onToggleAudio: () => {},
      videoEnabled: true,
      onToggleVideo: () => {},
      onLeave: () => {
        room.removeAllListeners()
        room.disconnect()
      },
      extraControls: !canPlaybackAudio
        ? createElement(
            'button',
            {
              type: 'button',
              'data-testid': 'enable-audio',
              onClick: () => {
                void room.startAudio()
              },
            },
            'Enable audio',
          )
        : undefined,
    }),
  )
}

describe('@molecule/app-video-call-controls-react media lifecycle', () => {
  let container: HTMLDivElement
  let root: Root

  beforeEach(() => {
    ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => {
      root.unmount()
    })
    container.remove()
  })

  it('attaches/detaches video tracks on mount, track swap, and unmount, plays remote audio only, and cleans up room listeners on unmount', async () => {
    const room = createFakeRoom()
    const localVideo = createFakeTrack('local-v1')
    const localAudio = createFakeTrack('local-a1')
    const remoteVideo1 = createFakeTrack('remote-v1')
    const remoteVideo2 = createFakeTrack('remote-v2')
    const remoteAudio = createFakeTrack('remote-a1')

    await act(async () => {
      root.render(
        createElement(CallSession, {
          room,
          participants: [
            {
              id: 'u-local',
              name: 'Alice',
              isLocal: true,
              videoTrack: localVideo,
              audioTrack: localAudio,
            },
            {
              id: 'u-remote',
              name: 'Bob',
              isLocal: false,
              videoTrack: remoteVideo1,
              audioTrack: remoteAudio,
            },
          ],
        }),
      )
    })

    const videos = container.querySelectorAll('video')
    const audios = container.querySelectorAll('audio')
    expect(videos).toHaveLength(2)
    expect(videos[0].muted).toBe(true)
    expect(videos[1].muted).toBe(true)

    // Remote audio renders an <audio> element; local microphone is NEVER attached to <audio>.
    expect(audios).toHaveLength(1)
    expect(localVideo.attach).toHaveBeenCalledTimes(1)
    expect(localVideo.attach).toHaveBeenCalledWith(videos[0])
    expect(localAudio.attach).not.toHaveBeenCalled()
    expect(remoteVideo1.attach).toHaveBeenCalledWith(videos[1])
    expect(remoteAudio.attach).toHaveBeenCalledWith(audios[0])
    expect(room.listenerCount()).toBe(1)

    // Autoplay blocked -> recovery button renders and triggers room.startAudio().
    await act(async () => {
      room.canPlaybackAudio = false
      room.emit('audioPlaybackStatusChanged')
    })
    const enableBtn = container.querySelector<HTMLButtonElement>('[data-testid="enable-audio"]')
    expect(enableBtn).not.toBeNull()
    await act(async () => {
      enableBtn!.click()
    })
    expect(room.startAudio).toHaveBeenCalledTimes(1)
    expect(container.querySelector('[data-testid="enable-audio"]')).toBeNull()

    // Swapping remote video track detaches the previous track and attaches the new one.
    await act(async () => {
      root.render(
        createElement(CallSession, {
          room,
          participants: [
            {
              id: 'u-local',
              name: 'Alice',
              isLocal: true,
              videoTrack: localVideo,
              audioTrack: localAudio,
            },
            {
              id: 'u-remote',
              name: 'Bob',
              isLocal: false,
              videoTrack: remoteVideo2,
              audioTrack: remoteAudio,
            },
          ],
        }),
      )
    })
    expect(remoteVideo1.detach).toHaveBeenCalledWith(videos[1])
    expect(remoteVideo2.attach).toHaveBeenCalledWith(videos[1])

    // Unmounting detaches remaining tracks, removes all room listeners, and disconnects room.
    await act(async () => {
      root.unmount()
    })
    expect(localVideo.detach).toHaveBeenCalledTimes(1)
    expect(remoteVideo2.detach).toHaveBeenCalledTimes(1)
    expect(remoteAudio.detach).toHaveBeenCalledTimes(1)
    expect(room.removeAllListeners).toHaveBeenCalled()
    expect(room.disconnect).toHaveBeenCalled()
    expect(room.listenerCount()).toBe(0)
  })

  it('disconnects and clears listeners when unmounted while room.connect() is still pending', async () => {
    let resolveConnect!: () => void
    const pendingConnect = new Promise<void>((resolve) => {
      resolveConnect = resolve
    })
    const room = createFakeRoom(() => pendingConnect)
    const localVideo = createFakeTrack('local-v-pending')
    const localAudio = createFakeTrack('local-a-pending')

    await act(async () => {
      root.render(
        createElement(CallSession, {
          room,
          participants: [
            {
              id: 'u-local',
              name: 'Alice',
              isLocal: true,
              videoTrack: localVideo,
              audioTrack: localAudio,
            },
          ],
        }),
      )
    })

    // User navigates away before connect() resolves.
    await act(async () => {
      root.unmount()
    })
    expect(room.removeAllListeners).toHaveBeenCalledTimes(1)
    expect(room.disconnect).toHaveBeenCalledTimes(1)
    expect(localVideo.detach).toHaveBeenCalledTimes(1)

    // When the in-flight connect() finally resolves after unmount, teardown runs again cleanly.
    await act(async () => {
      resolveConnect()
      await pendingConnect
    })
    expect(room.disconnect).toHaveBeenCalledTimes(2)
    expect(room.listenerCount()).toBe(0)
  })
})
