// @vitest-environment jsdom
/**
 * Executable DOM media-lifecycle tests for `@molecule/app-video-call-controls-solid`.
 *
 * Verifies WebRTC/LiveKit media wiring around `<ParticipantTile>` and
 * `<VideoCallControls>`: `track.attach(el)` and `track.detach(el)` on mount,
 * track swap, and unmount; muted `<video>` with remote-only `<audio>` playback
 * (never local microphone); autoplay audio recovery via `room.startAudio()`; and
 * `room.removeAllListeners()` + `room.disconnect()` on unmount or navigation
 * while `room.connect()` is still pending.
 *
 * @module
 */

import { createEffect, createMemo, createSignal, Index, type JSX, onCleanup, Show } from 'solid-js'
import { render } from 'solid-js/web'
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

vi.mock('@molecule/app-solid', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useTranslation: () => ({
    t: (_key: string, _values?: unknown, opts?: { defaultValue?: string }) =>
      opts?.defaultValue ?? _key,
  }),
}))

vi.mock('@molecule/app-ui-solid', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  Button: (await import('./mock-button.jsx')).MockButton,
}))

const { ParticipantTile } = await import('../ParticipantTile.jsx')
const { VideoCallControls } = await import('../VideoCallControls.jsx')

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

function AttachedVideo(props: { track: FakeTrack }): JSX.Element {
  let videoEl: HTMLVideoElement | undefined
  const currentTrack = createMemo(() => props.track)
  createEffect(() => {
    const track = currentTrack()
    if (!videoEl) return
    const el = videoEl
    track.attach(el)
    onCleanup(() => {
      track.detach(el)
    })
  })
  return (
    <video
      ref={(el) => {
        videoEl = el
      }}
      autoplay
      playsinline
      muted
      prop:muted={true}
    />
  )
}

function RemoteAudio(props: { track: FakeTrack }): JSX.Element {
  let audioEl: HTMLAudioElement | undefined
  const currentTrack = createMemo(() => props.track)
  createEffect(() => {
    const track = currentTrack()
    if (!audioEl) return
    const el = audioEl
    track.attach(el)
    onCleanup(() => {
      track.detach(el)
    })
  })
  return (
    <audio
      ref={(el) => {
        audioEl = el
      }}
      autoplay
    />
  )
}

interface CallParticipant {
  id: string
  name: string
  isLocal: boolean
  videoTrack: FakeTrack
  audioTrack: FakeTrack
}

function CallSession(props: { room: FakeRoom; participants: CallParticipant[] }): JSX.Element {
  const [canPlaybackAudio, setCanPlaybackAudio] = createSignal(props.room.canPlaybackAudio)

  createEffect(() => {
    const room = props.room
    let active = true
    const onPlaybackChange = (): void => {
      setCanPlaybackAudio(room.canPlaybackAudio)
    }
    room.on('audioPlaybackStatusChanged', onPlaybackChange)
    void room.connect('wss://livekit.example.com', 'tok-user-1').then(() => {
      if (!active) {
        room.removeAllListeners()
        room.disconnect()
      }
    })
    onCleanup(() => {
      active = false
      room.removeAllListeners()
      room.disconnect()
    })
  })

  return (
    <div>
      <Index each={props.participants}>
        {(participant) => (
          <div data-participant={participant().id}>
            <ParticipantTile
              name={participant().name}
              isLocal={participant().isLocal}
              audioEnabled={true}
              videoSlot={<AttachedVideo track={participant().videoTrack} />}
            />
            <Show when={!participant().isLocal}>
              <RemoteAudio track={participant().audioTrack} />
            </Show>
          </div>
        )}
      </Index>
      <VideoCallControls
        audioEnabled={true}
        onToggleAudio={() => {}}
        videoEnabled={true}
        onToggleVideo={() => {}}
        onLeave={() => {
          props.room.removeAllListeners()
          props.room.disconnect()
        }}
        extraControls={
          <Show when={!canPlaybackAudio()}>
            <button
              type="button"
              data-testid="enable-audio"
              onClick={() => {
                void props.room.startAudio()
              }}
            >
              Enable audio
            </button>
          </Show>
        }
      />
    </div>
  )
}

describe('@molecule/app-video-call-controls-solid media lifecycle', () => {
  let container: HTMLDivElement
  let dispose: (() => void) | null = null

  beforeEach(() => {
    container = document.createElement('div')
    document.body.appendChild(container)
  })

  afterEach(() => {
    if (dispose) {
      dispose()
      dispose = null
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

    const [participants, setParticipants] = createSignal<CallParticipant[]>([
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
    ])

    dispose = render(() => <CallSession room={room} participants={participants()} />, container)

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
    const enableBtn = container.querySelector<HTMLButtonElement>('[data-testid="enable-audio"]')
    expect(enableBtn).not.toBeNull()
    enableBtn!.click()
    await Promise.resolve()
    expect(room.startAudio).toHaveBeenCalledTimes(1)
    expect(container.querySelector('[data-testid="enable-audio"]')).toBeNull()

    // Swapping remote video track detaches the previous track and attaches the new one.
    setParticipants([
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
    expect(remoteVideo1.detach).toHaveBeenCalledWith(videos[1])
    expect(remoteVideo2.attach).toHaveBeenCalledWith(videos[1])

    // Unmounting detaches remaining tracks, removes all room listeners, and disconnects room.
    dispose()
    dispose = null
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

    dispose = render(
      () => (
        <CallSession
          room={room}
          participants={[
            {
              id: 'u-local',
              name: 'Alice',
              isLocal: true,
              videoTrack: localVideo,
              audioTrack: localAudio,
            },
          ]}
        />
      ),
      container,
    )

    // User navigates away before connect() resolves.
    dispose()
    dispose = null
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
