// @vitest-environment jsdom
/**
 * Unit tests of `AudioRecorder` — the port of
 * `@molecule/app-audio-recorder-react`'s own suite. The React suite renders the
 * component with mocked UI dependencies and asserts the markup; this port
 * mounts the same mocked tree through Angular's real renderer (the same
 * `createApplication` + JIT host approach the conformance kit's Angular adapter
 * uses) and asserts the same behavior.
 *
 * The browser MediaRecorder + getUserMedia APIs are mocked the same way React's
 * tests mock them (jsdom doesn't ship either), so the lifecycle is
 * deterministic.
 *
 * @module
 */

import assert from 'node:assert/strict'

import '@angular/compiler'
import {
  type ApplicationRef,
  ChangeDetectionStrategy,
  Component,
  type ComponentRef,
  createComponent,
  provideZonelessChangeDetection,
} from '@angular/core'
import { createApplication } from '@angular/platform-browser'
import { getByRole, within } from '@testing-library/dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@molecule/app-ui', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getClassMap: () => ({
    cn: (...args: unknown[]) => args.flat().filter(Boolean).join(' '),
    flex: () => 'flex',
    textSize: () => 'text',
    fontWeight: () => 'fw',
    button: (opts?: { variant?: string; color?: string; size?: string }) =>
      `button-${opts?.variant ?? 'solid'}-${opts?.color ?? 'default'}-${opts?.size ?? 'md'}`,
    touchTargetCompact: 'touch-target-compact',
  }),
}))

vi.mock('@molecule/app-angular', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('@molecule/app-angular')
  return {
    ...actual,
    useTranslation: () => ({
      t: (_key: string, values?: Record<string, unknown>, opts?: { defaultValue?: string }) => {
        let s = opts?.defaultValue ?? _key
        if (values) {
          for (const [k, v] of Object.entries(values)) {
            s = s.replaceAll(`{{${k}}}`, String(v))
          }
        }
        return s
      },
    }),
  }
})

import type { AudioRecorderProps } from '../types.js'

const { AudioRecorder } = await import('../audio-recorder.component.js')

/** The host template: every input bound from `p`. */
const TEMPLATE = `<div mol-audio-recorder [onRecorded]="p['onRecorded']" [onError]="p['onError']" [mimeType]="p['mimeType']" [maxDurationSeconds]="p['maxDurationSeconds']" [dataMolId]="p['dataMolId']" [className]="p['className']"></div>`

interface FakeRecorderListeners {
  dataavailable?: (e: BlobEvent) => void
  stop?: () => void
  error?: () => void
}

/**
 * Minimal in-memory stub that replaces the browser MediaRecorder in jsdom tests.
 */
class FakeMediaRecorder {
  static instances: FakeMediaRecorder[] = []

  /** The formats implemented by this browser fixture. */
  static isTypeSupported(mimeType: string): boolean {
    return mimeType === 'audio/webm' || mimeType === 'audio/ogg;codecs=opus'
  }

  state: 'inactive' | 'recording' | 'paused' = 'inactive'
  mimeType: string
  private listeners: FakeRecorderListeners = {}

  constructor(_stream: MediaStream, opts?: MediaRecorderOptions) {
    if (opts?.mimeType && !FakeMediaRecorder.isTypeSupported(opts.mimeType)) {
      throw new DOMException('Unsupported recording MIME type', 'NotSupportedError')
    }
    this.mimeType = opts?.mimeType ?? 'audio/webm'
    FakeMediaRecorder.instances.push(this)
  }

  /**
   * Registers a listener for the given recorder event type.
   *
   * @param type - The event type.
   * @param listener - The listener.
   */
  addEventListener<K extends keyof FakeRecorderListeners>(
    type: K,
    listener: NonNullable<FakeRecorderListeners[K]>,
  ): void {
    this.listeners[type] = listener as FakeRecorderListeners[K]
  }

  /**
   * No-op stub satisfying the EventTarget interface shape.
   */
  removeEventListener(): void {
    /* no-op */
  }

  /**
   * Transitions state to recording.
   */
  start(): void {
    this.state = 'recording'
  }

  /**
   * Transitions state to paused.
   */
  pause(): void {
    this.state = 'paused'
  }

  /**
   * Transitions state back to recording from paused.
   */
  resume(): void {
    this.state = 'recording'
  }

  /**
   * Finalises recording: fires the dataavailable and stop events then marks state inactive.
   */
  stop(): void {
    this.state = 'inactive'
    this.listeners.dataavailable?.({
      data: new Blob(['hello'], { type: this.mimeType }),
    } as BlobEvent)
    this.listeners.stop?.()
  }

  /**
   * Simulates a MediaRecorder error event for testing error-handling paths.
   */
  triggerError(): void {
    this.listeners.error?.()
    this.stop()
  }
}

const originalNavigator = globalThis.navigator
let mockGetUserMedia: ReturnType<typeof vi.fn>
let mockTrackStop: ReturnType<typeof vi.fn>

/** A mounted spec host: its DOM, change detection, and a teardown. */
interface Mounted {
  /** The host element whose children the component template produced. */
  readonly host: HTMLElement
  /** Runs change detection. */
  detect(): void
  /** Destroys the app and removes the host. */
  destroy(): Promise<void>
}

const mounted: Mounted[] = []

beforeEach(() => {
  FakeMediaRecorder.instances = []
  mockTrackStop = vi.fn()
  mockGetUserMedia = vi.fn(async () => ({
    getTracks: () => [{ stop: mockTrackStop }],
  }))
  ;(globalThis as { MediaRecorder?: unknown }).MediaRecorder = FakeMediaRecorder
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: { mediaDevices: { getUserMedia: mockGetUserMedia } },
  })
})

afterEach(async () => {
  for (const m of mounted.splice(0)) await m.destroy()
  document.body.innerHTML = ''
  delete (globalThis as { MediaRecorder?: unknown }).MediaRecorder
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: originalNavigator,
  })
})

/**
 * Mounts an {@link AudioRecorder} with the given props and remembers it for
 * teardown.
 *
 * @param props - The recorder props.
 * @returns The mounted host.
 */
const mountRecorder = async (props: Record<string, unknown>): Promise<Mounted> => {
  const Host = Component({
    selector: 'mol-spec-host',
    standalone: true,
    imports: [AudioRecorder],
    changeDetection: ChangeDetectionStrategy.Eager,
    template: TEMPLATE,
  })(
    class SpecHost {
      /** The props the template binds. */
      p: Record<string, unknown> = props
    },
  )
  const appRef: ApplicationRef = await createApplication({
    providers: [provideZonelessChangeDetection()],
  })
  const ref: ComponentRef<{ p: Record<string, unknown> }> = createComponent(Host, {
    environmentInjector: appRef.injector,
  })
  const host = ref.location.nativeElement as HTMLElement
  document.body.appendChild(host)
  appRef.attachView(ref.hostView)
  appRef.tick()
  const entry: Mounted = {
    host,
    detect: () => appRef.tick(),
    destroy: async () => {
      appRef.destroy()
      host.remove()
    },
  }
  mounted.push(entry)
  return entry
}

/** Lets the recorder's pending promises and Angular's change detection settle. */
const flush = async (m: Mounted): Promise<void> => {
  await new Promise((resolve) => setTimeout(resolve, 0))
  m.detect()
}

/**
 * Clicks an element the way a user would, then settles.
 *
 * @param m - The mounted host.
 * @param el - The element.
 */
const click = async (m: Mounted, el: Element | null): Promise<void> => {
  if (!el) throw new Error('no element to click')
  el.dispatchEvent(new MouseEvent('click', { bubbles: true }))
  await flush(m)
}

/**
 * Defers the browser's microphone response until the test grants access.
 *
 * @returns A callback that grants the pending request.
 */
function deferMicrophoneGrant(): () => void {
  const stream = { getTracks: () => [{ stop: mockTrackStop }] }
  const acquisition = Promise.withResolvers<typeof stream>()
  mockGetUserMedia.mockReturnValueOnce(acquisition.promise)
  return () => acquisition.resolve(stream)
}

describe('<AudioRecorder>', () => {
  it('renders idle state with a Record button', async () => {
    await mountRecorder({ onRecorded: () => {} })
    expect(getByRole(document.body, 'button', { name: /record/i })).toBeDefined()
    const status = getByRole(document.body, 'group').querySelector(
      '[data-mol-id="audio-recorder-status"]',
    )
    expect(status?.textContent).toContain('Ready')
  })

  it('forwards dataMolId to the wrapper', async () => {
    const { host } = await mountRecorder({ dataMolId: 'voice-note', onRecorded: () => {} })
    expect(host.querySelector('[data-mol-id="voice-note"]')).not.toBeNull()
  })

  it('starts recording when Record is clicked', async () => {
    const m = await mountRecorder({ onRecorded: () => {} })
    await click(m, getByRole(document.body, 'button', { name: /record/i }))
    expect(mockGetUserMedia).toHaveBeenCalledTimes(1)
    expect(FakeMediaRecorder.instances).toHaveLength(1)
    expect(FakeMediaRecorder.instances[0]?.state).toBe('recording')
    expect(getByRole(document.body, 'button', { name: /pause/i })).toBeDefined()
    expect(getByRole(document.body, 'button', { name: /^stop$/i })).toBeDefined()
  })

  it('acquires the microphone only once during repeated Record presses', async () => {
    const grant = deferMicrophoneGrant()
    const m = await mountRecorder({ onRecorded: vi.fn() })
    const record = getByRole(document.body, 'button', { name: /record/i })
    await click(m, record)
    await click(m, record)
    grant()
    await flush(m)

    expect(mockGetUserMedia).toHaveBeenCalledExactlyOnceWith({ audio: true })
    expect(FakeMediaRecorder.instances).toHaveLength(1)
  })

  it('releases the browser microphone granted after unmount', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    try {
      const grant = deferMicrophoneGrant()
      const onRecorded = vi.fn()
      const onError = vi.fn()
      const m = await mountRecorder({ onRecorded, onError })
      await click(m, getByRole(document.body, 'button', { name: /record/i }))
      assert.equal(mounted.pop(), m)
      await m.destroy()
      grant()
      await new Promise((resolve) => setTimeout(resolve, 0))

      expect(mockTrackStop).toHaveBeenCalledTimes(1)
      expect(FakeMediaRecorder.instances).toHaveLength(0)
      expect(onRecorded).not.toHaveBeenCalled()
      expect(onError).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })

  it('pauses and resumes via the buttons', async () => {
    const m = await mountRecorder({ onRecorded: () => {} })
    await click(m, getByRole(document.body, 'button', { name: /record/i }))
    await click(m, getByRole(document.body, 'button', { name: /pause/i }))
    expect(FakeMediaRecorder.instances[0]?.state).toBe('paused')
    expect(getByRole(document.body, 'button', { name: /resume/i })).toBeDefined()
    await click(m, getByRole(document.body, 'button', { name: /resume/i }))
    expect(FakeMediaRecorder.instances[0]?.state).toBe('recording')
  })

  it('emits onRecorded with a Blob when stopped', async () => {
    const onRecorded = vi.fn()
    const m = await mountRecorder({ onRecorded })
    await click(m, getByRole(document.body, 'button', { name: /record/i }))
    await click(m, getByRole(document.body, 'button', { name: /^stop$/i }))
    expect(onRecorded).toHaveBeenCalledTimes(1)
    const arg = onRecorded.mock.calls[0]?.[0]
    expect(arg.blob).toBeInstanceOf(Blob)
    expect(arg.mimeType).toBe('audio/webm')
    expect(typeof arg.durationSeconds).toBe('number')
  })

  it('uses a custom mimeType when supported', async () => {
    const onRecorded = vi.fn()
    const m = await mountRecorder({ mimeType: 'audio/ogg;codecs=opus', onRecorded })
    await click(m, getByRole(document.body, 'button', { name: /record/i }))
    await click(m, getByRole(document.body, 'button', { name: /^stop$/i }))
    expect(onRecorded.mock.calls[0]?.[0].mimeType).toBe('audio/ogg;codecs=opus')
  })

  it('records an unsupported preference in the browser default and returns its portable file', async () => {
    const onRecorded = vi.fn<AudioRecorderProps['onRecorded']>()
    const onError = vi.fn()
    const m = await mountRecorder({ mimeType: 'audio/x-unsupported', onRecorded, onError })
    await click(m, getByRole(document.body, 'button', { name: /record/i }))
    expect(onError).not.toHaveBeenCalled()
    expect(FakeMediaRecorder.instances[0]?.mimeType).toBe('audio/webm')
    await click(m, getByRole(document.body, 'button', { name: /^stop$/i }))
    expect(onRecorded).toHaveBeenCalledTimes(1)
    const result = onRecorded.mock.calls[0]?.[0]
    expect(result?.mimeType).toBe('audio/webm')
    expect(result?.blob).toBeInstanceOf(Blob)
    expect(result?.file).toMatchObject({ name: 'recording.webm', type: 'audio/webm', size: 5 })
    await expect(result?.file.arrayBuffer()).resolves.toEqual(
      new TextEncoder().encode('hello').buffer,
    )
  })

  it('delivers the same bytes through the portable result and multipart upload', async () => {
    const onRecorded = vi.fn<AudioRecorderProps['onRecorded']>()
    const m = await mountRecorder({ onRecorded })
    await click(m, getByRole(document.body, 'button', { name: /record/i }))
    await click(m, getByRole(document.body, 'button', { name: /^stop$/i }))
    const result = onRecorded.mock.calls[0]?.[0]
    expect(result?.file).toMatchObject({ type: 'audio/webm', size: 5 })

    const form = new FormData()
    result?.file.appendTo(form, 'audio')
    const part = form.get('audio')
    assert(part instanceof File)
    expect(part.name).toBe(result?.file.name)
    expect(part.type).toBe(result?.mimeType)
    const bytes = new TextEncoder().encode('hello').buffer
    await expect(part.arrayBuffer()).resolves.toEqual(bytes)
    await expect(result?.file.arrayBuffer()).resolves.toEqual(bytes)
    await expect(result?.blob.arrayBuffer()).resolves.toEqual(bytes)
  })

  it('reports active duration at Stop even when the recorder delivers its bytes later', async () => {
    const onRecorded = vi.fn<AudioRecorderProps['onRecorded']>()
    const m = await mountRecorder({ onRecorded })
    const time = vi.spyOn(Date, 'now')
    try {
      time.mockReturnValue(1_000)
      await click(m, getByRole(document.body, 'button', { name: /record/i }))

      time.mockReturnValue(2_600)
      await click(m, getByRole(document.body, 'button', { name: /^pause$/i }))
      time.mockReturnValue(8_600)
      await click(m, getByRole(document.body, 'button', { name: /^resume$/i }))

      const recorder = FakeMediaRecorder.instances[0]
      assert(recorder)
      const finish = recorder.stop.bind(recorder)
      const stop = vi.spyOn(recorder, 'stop').mockImplementationOnce(() => {
        recorder.state = 'inactive'
      })
      time.mockReturnValue(10_100)
      await click(m, getByRole(document.body, 'button', { name: /^stop$/i }))
      expect(stop).toHaveBeenCalledTimes(1)
      expect(onRecorded).not.toHaveBeenCalled()

      time.mockReturnValue(16_100)
      finish()
      await flush(m)
      expect(onRecorded).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ durationSeconds: 3 }),
      )
    } finally {
      time.mockRestore()
    }
  })

  it('releases the microphone and reports recording failure when the recorder cannot start', async () => {
    const error = new Error('Recorder start failed')
    vi.spyOn(FakeMediaRecorder.prototype, 'start').mockImplementationOnce(() => {
      throw error
    })
    const onError = vi.fn()
    const m = await mountRecorder({ onRecorded: () => {}, onError })
    await click(m, getByRole(document.body, 'button', { name: /record/i }))
    expect(getByRole(document.body, 'alert').textContent).toBe(
      'Recording failed. Please try again.',
    )
    expect(mockTrackStop).toHaveBeenCalledTimes(1)
    expect(onError).toHaveBeenCalledExactlyOnceWith(error)
  })

  it('stops the underlying mic stream when recording finishes', async () => {
    const m = await mountRecorder({ onRecorded: () => {} })
    await click(m, getByRole(document.body, 'button', { name: /record/i }))
    await click(m, getByRole(document.body, 'button', { name: /^stop$/i }))
    expect(mockTrackStop).toHaveBeenCalled()
  })

  it('shows an error message when getUserMedia rejects', async () => {
    const onError = vi.fn()
    mockGetUserMedia.mockImplementationOnce(async () => {
      throw new DOMException('Microphone access denied', 'NotAllowedError')
    })
    const m = await mountRecorder({ onRecorded: () => {}, onError })
    await click(m, getByRole(document.body, 'button', { name: /record/i }))
    expect(onError).toHaveBeenCalledTimes(1)
    expect(within(document.body).getByRole('alert').textContent).toMatch(/microphone/i)
  })

  it('reports an unreadable microphone as a recording failure', async () => {
    mockGetUserMedia.mockRejectedValueOnce(
      new DOMException('The microphone is already in use', 'NotReadableError'),
    )
    const onRecorded = vi.fn()
    const onError = vi.fn()
    const m = await mountRecorder({ onRecorded, onError })
    await click(m, getByRole(document.body, 'button', { name: /record/i }))

    expect(getByRole(document.body, 'alert').textContent).toBe(
      'Recording failed. Please try again.',
    )
    expect(onError).toHaveBeenCalledTimes(1)
    expect(onRecorded).not.toHaveBeenCalled()
  })

  it('shows an unsupported message when MediaRecorder is missing', async () => {
    delete (globalThis as { MediaRecorder?: unknown }).MediaRecorder
    const onError = vi.fn()
    const m = await mountRecorder({ onRecorded: () => {}, onError })
    await click(m, getByRole(document.body, 'button', { name: /record/i }))
    expect(onError).toHaveBeenCalledTimes(1)
    expect(within(document.body).getByRole('alert').textContent).toMatch(/not supported/i)
  })

  it('surfaces MediaRecorder error events', async () => {
    const onRecorded = vi.fn()
    const onError = vi.fn()
    const m = await mountRecorder({ onRecorded, onError })
    await click(m, getByRole(document.body, 'button', { name: /record/i }))
    FakeMediaRecorder.instances[0]?.triggerError()
    m.detect()
    expect(onError).toHaveBeenCalledTimes(1)
    expect(within(document.body).getByRole('alert')).toBeDefined()
    expect(onRecorded).not.toHaveBeenCalled()
    expect(mockTrackStop).toHaveBeenCalledTimes(1)
  })

  it('exposes data-state attribute reflecting the current lifecycle', async () => {
    const m = await mountRecorder({ onRecorded: () => {} })
    const wrapper = m.host.querySelector('[data-mol-id="audio-recorder"]') as HTMLElement
    expect(wrapper.getAttribute('data-state')).toBe('idle')
    await click(m, getByRole(document.body, 'button', { name: /record/i }))
    expect(wrapper.getAttribute('data-state')).toBe('recording')
    await click(m, getByRole(document.body, 'button', { name: /pause/i }))
    expect(wrapper.getAttribute('data-state')).toBe('paused')
    await click(m, getByRole(document.body, 'button', { name: /^stop$/i }))
    expect(wrapper.getAttribute('data-state')).toBe('processed')
  })
})
