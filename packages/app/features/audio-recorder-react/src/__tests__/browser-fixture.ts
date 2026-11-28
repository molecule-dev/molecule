import { cleanup } from '@testing-library/react'
import { afterEach, beforeEach, vi } from 'vitest'

import { unbond } from '@molecule/app-bond'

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

vi.mock('@molecule/app-react', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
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
}))

/** Fake for the browser recording fallback. */
export class FakeMediaRecorder extends EventTarget {
  static instances: FakeMediaRecorder[] = []
  static isTypeSupported = (mime: string): boolean => mime === 'audio/ogg;codecs=opus'

  state: RecordingState = 'inactive'
  readonly mimeType: string

  constructor(_stream: MediaStream, options?: MediaRecorderOptions) {
    super()
    if (options?.mimeType && !FakeMediaRecorder.isTypeSupported(options.mimeType)) {
      throw new DOMException('Unsupported format', 'NotSupportedError')
    }
    this.mimeType = options?.mimeType ?? 'audio/webm'
    FakeMediaRecorder.instances.push(this)
  }

  start(): void {
    this.state = 'recording'
  }

  pause(): void {
    this.state = 'paused'
  }

  resume(): void {
    this.state = 'recording'
  }

  stop(): void {
    this.state = 'inactive'
    const data = new Blob(['hello'], { type: this.mimeType })
    this.dispatchEvent(Object.assign(new Event('dataavailable'), { data }))
    this.dispatchEvent(new Event('stop'))
  }

  triggerError(): void {
    this.dispatchEvent(new Event('error'))
  }
}

/** Counts released microphone tracks. */
export const mockTrackStop = vi.fn()
/** Media stream granted by the test browser. */
export const stream = { getTracks: () => [{ stop: mockTrackStop }] }
/** Controls microphone acquisition in browser tests. */
export const mockGetUserMedia = vi.fn(async () => stream)

beforeEach(() => {
  FakeMediaRecorder.instances = []
  mockTrackStop.mockClear()
  mockGetUserMedia.mockClear()
  vi.stubGlobal('MediaRecorder', FakeMediaRecorder)
  vi.stubGlobal('navigator', { mediaDevices: { getUserMedia: mockGetUserMedia } })
})

afterEach(() => {
  cleanup()
  unbond('audio-recording')
  vi.unstubAllGlobals()
})
