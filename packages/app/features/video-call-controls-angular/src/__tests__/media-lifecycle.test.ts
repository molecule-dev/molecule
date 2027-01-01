// @vitest-environment jsdom
/**
 * Executable DOM media-lifecycle tests for `@molecule/app-video-call-controls-angular`.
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

import '@angular/compiler'
import {
  type ApplicationRef,
  ChangeDetectionStrategy,
  ChangeDetectorRef,
  Component,
  type ComponentRef,
  createComponent,
  Directive,
  ElementRef,
  inject,
  type OnChanges,
  type OnDestroy,
  type OnInit,
  provideZonelessChangeDetection,
  type Type,
} from '@angular/core'
import { createApplication } from '@angular/platform-browser'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { provideDomPlacement } from '@molecule/app-angular'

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

vi.mock('@molecule/app-angular', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useTranslation: () => ({
    t: (_key: string, _values?: unknown, opts?: { defaultValue?: string }) =>
      opts?.defaultValue ?? _key,
  }),
}))

vi.mock('@molecule/app-ui-angular', async (importOriginal) => {
  const { Component } = await import('@angular/core')
  return {
    ...(await importOriginal<Record<string, unknown>>()),
    Button: Component({
      changeDetection: ChangeDetectionStrategy.Eager,
      selector: 'button[mol-button]',
      standalone: true,
      inputs: [
        'variant',
        'color',
        'size',
        'loading',
        'loadingText',
        'fullWidth',
        'className',
        'style',
        'testId',
        'disabled',
        'type',
      ],
      host: { type: 'button', 'data-button': '' },
      template: `<ng-content></ng-content>`,
    })(
      class MockButton {
        variant?: string
        color?: string
        size?: string
        loading?: boolean
        loadingText?: string
        fullWidth?: boolean
        className?: string
        style?: Record<string, unknown>
        testId?: string
        disabled?: boolean
        type?: string
      },
    ),
  }
})

const { ParticipantTile } = await import('../participant-tile.component.js')
const { VideoCallControls } = await import('../video-call-controls.component.js')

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

interface CallParticipant {
  id: string
  name: string
  isLocal: boolean
  videoTrack: FakeTrack
  audioTrack: FakeTrack
}

const AttachTrackDirective = Directive({
  selector: 'video[molAttachTrack], audio[molAttachTrack]',
  standalone: true,
  inputs: ['molAttachTrack'],
})(
  class AttachTrack implements OnChanges, OnDestroy {
    molAttachTrack?: FakeTrack
    private attachedTrack?: FakeTrack
    private readonly el: ElementRef<HTMLMediaElement> = inject(ElementRef)

    ngOnChanges(): void {
      if (this.attachedTrack === this.molAttachTrack) return
      if (this.attachedTrack) {
        this.attachedTrack.detach(this.el.nativeElement)
      }
      this.attachedTrack = this.molAttachTrack
      if (this.attachedTrack) {
        this.attachedTrack.attach(this.el.nativeElement)
      }
    }

    ngOnDestroy(): void {
      if (this.attachedTrack) {
        this.attachedTrack.detach(this.el.nativeElement)
        this.attachedTrack = undefined
      }
    }
  },
)

interface CallSessionInstance {
  room: FakeRoom
  participants: CallParticipant[]
  canPlaybackAudio: boolean
}

const CallSessionComponent = Component({
  changeDetection: ChangeDetectionStrategy.Eager,
  selector: 'mol-spec-call-session',
  standalone: true,
  imports: [
    ParticipantTile as Type<unknown>,
    VideoCallControls as Type<unknown>,
    AttachTrackDirective,
  ],
  template: `<div>
    @for (p of participants; track p.id) {
      <div [attr.data-participant]="p.id">
        <div mol-participant-tile [name]="p.name" [isLocal]="p.isLocal" [audioEnabled]="true">
          <video
            slot="videoSlot"
            [molAttachTrack]="p.videoTrack"
            autoplay
            playsinline
            [muted]="true"
          ></video>
        </div>
        @if (!p.isLocal) {
          <audio [molAttachTrack]="p.audioTrack" autoplay></audio>
        }
      </div>
    }
    <div
      mol-video-call-controls
      [audioEnabled]="true"
      [onToggleAudio]="noop"
      [videoEnabled]="true"
      [onToggleVideo]="noop"
      [onLeave]="onLeave"
    >
      @if (!canPlaybackAudio) {
        <button
          slot="extraControls"
          type="button"
          data-testid="enable-audio"
          (click)="enableAudio()"
        >
          Enable audio
        </button>
      }
    </div>
  </div>`,
})(
  class CallSession implements OnInit, OnDestroy {
    room!: FakeRoom
    participants: CallParticipant[] = []
    canPlaybackAudio = true
    private active = true
    private readonly cdr = inject(ChangeDetectorRef)

    readonly noop = (): void => {}
    readonly onLeave = (): void => {
      this.room.removeAllListeners()
      this.room.disconnect()
    }

    ngOnInit(): void {
      this.active = true
      this.canPlaybackAudio = this.room.canPlaybackAudio
      const onPlaybackChange = (): void => {
        this.canPlaybackAudio = this.room.canPlaybackAudio
        this.cdr.markForCheck()
      }
      this.room.on('audioPlaybackStatusChanged', onPlaybackChange)
      void this.room.connect('wss://livekit.example.com', 'tok-user-1').then(() => {
        if (!this.active) {
          this.room.removeAllListeners()
          this.room.disconnect()
        }
      })
    }

    enableAudio(): void {
      void this.room.startAudio()
    }

    ngOnDestroy(): void {
      this.active = false
      this.room.removeAllListeners()
      this.room.disconnect()
    }
  },
)

interface MountedSession {
  readonly host: HTMLElement
  readonly instance: CallSessionInstance
  tick(): void
  setParticipants(next: CallParticipant[]): void
  destroy(): void
}

async function mountSession(
  room: FakeRoom,
  participants: CallParticipant[],
): Promise<MountedSession> {
  const appRef: ApplicationRef = await createApplication({
    providers: [provideZonelessChangeDetection(), provideDomPlacement()],
  })
  const ref: ComponentRef<CallSessionInstance> = createComponent(CallSessionComponent, {
    environmentInjector: appRef.injector,
  })
  ref.instance.room = room
  ref.instance.participants = participants
  const host = ref.location.nativeElement as HTMLElement
  document.body.appendChild(host)
  appRef.attachView(ref.hostView)
  appRef.tick()
  return {
    host,
    instance: ref.instance,
    tick: () => {
      ref.changeDetectorRef.markForCheck()
      appRef.tick()
    },
    setParticipants: (next: CallParticipant[]) => {
      ref.instance.participants = next
      ref.changeDetectorRef.markForCheck()
      appRef.tick()
    },
    destroy: () => {
      appRef.destroy()
      host.remove()
    },
  }
}

describe('@molecule/app-video-call-controls-angular media lifecycle', () => {
  let session: MountedSession | null = null

  beforeEach(() => {
    session = null
  })

  afterEach(() => {
    if (session) {
      session.destroy()
      session = null
    }
  })

  it('attaches/detaches video tracks on mount, track swap, and unmount, plays remote audio only, and cleans up room listeners on unmount', async () => {
    const room = createFakeRoom()
    const localVideo = createFakeTrack('local-v1')
    const localAudio = createFakeTrack('local-a1')
    const remoteVideo1 = createFakeTrack('remote-v1')
    const remoteVideo2 = createFakeTrack('remote-v2')
    const remoteAudio = createFakeTrack('remote-a1')

    session = await mountSession(room, [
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

    const videos = session.host.querySelectorAll('video')
    const audios = session.host.querySelectorAll('audio')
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
    session.tick()
    const enableBtn = session.host.querySelector<HTMLButtonElement>('[data-testid="enable-audio"]')
    expect(enableBtn).not.toBeNull()
    enableBtn!.click()
    await Promise.resolve()
    session.tick()
    expect(room.startAudio).toHaveBeenCalledTimes(1)
    expect(session.host.querySelector('[data-testid="enable-audio"]')).toBeNull()

    // Swapping remote video track detaches the previous track and attaches the new one.
    session.setParticipants([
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
    session.destroy()
    session = null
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

    session = await mountSession(room, [
      {
        id: 'u-local',
        name: 'Alice',
        isLocal: true,
        videoTrack: localVideo,
        audioTrack: localAudio,
      },
    ])

    // User navigates away before connect() resolves.
    session.destroy()
    session = null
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
