// @vitest-environment jsdom
/**
 * Executable DOM media-lifecycle tests for `@molecule/app-video-call-controls-svelte`.
 *
 * Verifies WebRTC/LiveKit media wiring around `ParticipantTile` and
 * `VideoCallControls`: `track.attach(el)` and `track.detach(el)` on mount,
 * track swap, and unmount; muted `<video>` with remote-only `<audio>` playback
 * (never local microphone); autoplay audio recovery via `room.startAudio()`; and
 * `room.removeAllListeners()` + `room.disconnect()` on unmount or navigation
 * while `room.connect()` is still pending.
 *
 * @module
 */

import { flushSync, mount, unmount } from 'svelte'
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

vi.mock('@molecule/app-svelte', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useTranslation: () => ({
    t: (_key: string, _values?: unknown, opts?: { defaultValue?: string }) =>
      opts?.defaultValue ?? _key,
  }),
}))

vi.mock('@molecule/app-ui-svelte', async (importOriginal) => {
  const { default: MockButton } = await import('./mock-button.svelte')
  return { ...(await importOriginal<Record<string, unknown>>()), Button: MockButton }
})

import type { CallParticipant, FakeRoom, FakeTrack } from './MediaLifecycleHost.svelte'

const { default: MediaLifecycleHost } = await import('./MediaLifecycleHost.svelte')

interface SpiedTrack extends FakeTrack {
  attach: ReturnType<typeof vi.fn<(el: HTMLMediaElement) => HTMLMediaElement>>
  detach: ReturnType<typeof vi.fn<(el: HTMLMediaElement) => HTMLMediaElement[]>>
}

function createFakeTrack(id: string): SpiedTrack {
  return {
    id,
    attach: vi.fn((el: HTMLMediaElement) => el),
    detach: vi.fn((el: HTMLMediaElement) => [el]),
  }
}

interface SpiedRoom extends FakeRoom {
  connect: ReturnType<typeof vi.fn<(url: string, token: string) => Promise<void>>>
  disconnect: ReturnType<typeof vi.fn<() => void>>
  startAudio: ReturnType<typeof vi.fn<() => Promise<void>>>
  on: ReturnType<typeof vi.fn<(event: string, listener: () => void) => FakeRoom>>
  removeAllListeners: ReturnType<typeof vi.fn<() => FakeRoom>>
}

function createFakeRoom(connectImpl?: () => Promise<void>): SpiedRoom {
  const listeners = new Map<string, Set<() => void>>()
  const room: SpiedRoom = {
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

describe('@molecule/app-video-call-controls-svelte media lifecycle', () => {
  let container: HTMLDivElement
  let instance: ReturnType<typeof mount<typeof MediaLifecycleHost>> | null = null

  beforeEach(() => {
    container = document.createElement('div')
    document.body.appendChild(container)
  })

  afterEach(async () => {
    if (instance) {
      await unmount(instance)
      instance = null
    }
    container.remove()
  })

  it('attaches/detaches video tracks on mount, track swap, and unmount, plays remote audio only, and cleans up room listeners on unmount', async () => {
    const room = createFakeRoom()
    const localVideo = createFakeTrack('local-v1')
    const localAudio = createFakeTrack('local-a1')
    const remoteVideo1 = createFakeTrack('remote-v1')
    const remoteVideo2 = createFakeTrack('remote-v2')
    const remoteAudio = createFakeTrack('remote-a1')

    const initialParticipants: CallParticipant[] = [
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
    ]

    instance = mount(MediaLifecycleHost, {
      target: container,
      props: { room, initialParticipants },
    })
    flushSync()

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

    // Autoplay blocked: recovery button renders and triggers room.startAudio().
    room.canPlaybackAudio = false
    room.emit('audioPlaybackStatusChanged')
    flushSync()

    const enableBtn = container.querySelector<HTMLButtonElement>('[data-testid="enable-audio"]')
    expect(enableBtn).not.toBeNull()
    enableBtn!.click()
    await Promise.resolve()
    flushSync()
    expect(room.startAudio).toHaveBeenCalledTimes(1)
    expect(container.querySelector('[data-testid="enable-audio"]')).toBeNull()

    // Swapping remote video track detaches the previous track and attaches the new one.
    instance.setParticipants([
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
    ])
    flushSync()
    expect(remoteVideo1.detach).toHaveBeenCalledWith(videos[1])
    expect(remoteVideo2.attach).toHaveBeenCalledWith(videos[1])

    // Unmounting detaches remaining tracks, removes all room listeners, and disconnects room.
    await unmount(instance)
    instance = null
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

    instance = mount(MediaLifecycleHost, {
      target: container,
      props: {
        room,
        initialParticipants: [
          {
            id: 'u-local',
            name: 'Alice',
            isLocal: true,
            videoTrack: localVideo,
            audioTrack: localAudio,
          },
        ],
      },
    })
    flushSync()

    // User navigates away before connect() resolves.
    await unmount(instance)
    instance = null
    expect(room.removeAllListeners).toHaveBeenCalledTimes(1)
    expect(room.disconnect).toHaveBeenCalledTimes(1)
    expect(localVideo.detach).toHaveBeenCalledTimes(1)

    // When the in-flight connect() finally resolves after unmount, teardown runs again cleanly.
    resolveConnect()
    await pendingConnect
    await Promise.resolve()
    expect(room.disconnect).toHaveBeenCalledTimes(2)
    expect(room.listenerCount()).toBe(0)
  })
})
