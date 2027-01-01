// @vitest-environment jsdom
/**
 * Executable DOM media-lifecycle tests for `@molecule/app-video-call-controls-vue`.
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

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  type App,
  createApp,
  defineComponent,
  h,
  nextTick,
  onMounted,
  onUnmounted,
  type PropType,
  ref,
  shallowRef,
  type VNodeChild,
  watchEffect,
} from 'vue'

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

vi.mock('@molecule/app-vue', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useTranslation: () => ({
    t: (_key: string, _values?: unknown, opts?: { defaultValue?: string }) =>
      opts?.defaultValue ?? _key,
  }),
}))

vi.mock('@molecule/app-ui-vue', async (importOriginal) => {
  const { defineComponent, h } = await import('vue')
  return {
    ...(await importOriginal<Record<string, unknown>>()),
    Button: defineComponent({
      name: 'MockButton',
      inheritAttrs: false,
      setup(_, { attrs, slots }) {
        return (): VNodeChild =>
          h(
            'button',
            {
              type: 'button',
              onClick: attrs.onClick,
              'aria-pressed': attrs['aria-pressed'],
              'aria-label': attrs['aria-label'],
            },
            slots.default?.(),
          )
      },
    }),
  }
})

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

const AttachedVideo = defineComponent({
  name: 'AttachedVideo',
  props: {
    track: { type: Object as PropType<FakeTrack>, required: true },
  },
  setup(props) {
    const videoRef = ref<HTMLVideoElement | null>(null)
    watchEffect(
      (onCleanup) => {
        const el = videoRef.value
        const track = props.track
        if (!el) return
        track.attach(el)
        onCleanup(() => {
          track.detach(el)
        })
      },
      { flush: 'post' },
    )
    return () => h('video', { ref: videoRef, autoplay: true, playsinline: true, muted: true })
  },
})

const RemoteAudio = defineComponent({
  name: 'RemoteAudio',
  props: {
    track: { type: Object as PropType<FakeTrack>, required: true },
  },
  setup(props) {
    const audioRef = ref<HTMLAudioElement | null>(null)
    watchEffect(
      (onCleanup) => {
        const el = audioRef.value
        const track = props.track
        if (!el) return
        track.attach(el)
        onCleanup(() => {
          track.detach(el)
        })
      },
      { flush: 'post' },
    )
    return () => h('audio', { ref: audioRef, autoplay: true })
  },
})

interface CallParticipant {
  id: string
  name: string
  isLocal: boolean
  videoTrack: FakeTrack
  audioTrack: FakeTrack
}

const CallSession = defineComponent({
  name: 'CallSession',
  props: {
    room: { type: Object as PropType<FakeRoom>, required: true },
    participants: { type: Array as PropType<CallParticipant[]>, required: true },
  },
  setup(props) {
    const canPlaybackAudio = ref(props.room.canPlaybackAudio)
    let active = true

    onMounted(() => {
      active = true
      const onPlaybackChange = (): void => {
        canPlaybackAudio.value = props.room.canPlaybackAudio
      }
      props.room.on('audioPlaybackStatusChanged', onPlaybackChange)
      void props.room.connect('wss://livekit.example.com', 'tok-user-1').then(() => {
        if (!active) {
          props.room.removeAllListeners()
          props.room.disconnect()
        }
      })
    })

    onUnmounted(() => {
      active = false
      props.room.removeAllListeners()
      props.room.disconnect()
    })

    return () =>
      h('div', null, [
        ...props.participants.map((p) =>
          h('div', { key: p.id, 'data-participant': p.id }, [
            h(
              ParticipantTile,
              { name: p.name, isLocal: p.isLocal, audioEnabled: true },
              {
                videoSlot: () => [h(AttachedVideo, { track: p.videoTrack })],
              },
            ),
            !p.isLocal ? h(RemoteAudio, { track: p.audioTrack }) : null,
          ]),
        ),
        h(
          VideoCallControls,
          {
            audioEnabled: true,
            onToggleAudio: () => {},
            videoEnabled: true,
            onToggleVideo: () => {},
            onLeave: () => {
              props.room.removeAllListeners()
              props.room.disconnect()
            },
          },
          !canPlaybackAudio.value
            ? {
                extraControls: () => [
                  h(
                    'button',
                    {
                      type: 'button',
                      'data-testid': 'enable-audio',
                      onClick: () => {
                        void props.room.startAudio()
                      },
                    },
                    'Enable audio',
                  ),
                ],
              }
            : undefined,
        ),
      ])
  },
})

describe('@molecule/app-video-call-controls-vue media lifecycle', () => {
  let container: HTMLDivElement
  let app: App | null = null

  beforeEach(() => {
    container = document.createElement('div')
    document.body.appendChild(container)
  })

  afterEach(() => {
    if (app) {
      app.unmount()
      app = null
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

    const participants = shallowRef<CallParticipant[]>([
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

    app = createApp(
      defineComponent({
        render: () => h(CallSession, { room, participants: participants.value }),
      }),
    )
    app.mount(container)
    await nextTick()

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
    await nextTick()

    const enableBtn = container.querySelector<HTMLButtonElement>('[data-testid="enable-audio"]')
    expect(enableBtn).not.toBeNull()
    enableBtn!.click()
    await nextTick()
    expect(room.startAudio).toHaveBeenCalledTimes(1)
    expect(container.querySelector('[data-testid="enable-audio"]')).toBeNull()

    // Swapping remote video track detaches the previous track and attaches the new one.
    participants.value = [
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
    ]
    await nextTick()
    expect(remoteVideo1.detach).toHaveBeenCalledWith(videos[1])
    expect(remoteVideo2.attach).toHaveBeenCalledWith(videos[1])

    // Unmounting detaches remaining tracks, removes all room listeners, and disconnects room.
    app.unmount()
    app = null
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

    app = createApp(
      defineComponent({
        render: () =>
          h(CallSession, {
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
      }),
    )
    app.mount(container)
    await nextTick()

    // User navigates away before connect() resolves.
    app.unmount()
    app = null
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
