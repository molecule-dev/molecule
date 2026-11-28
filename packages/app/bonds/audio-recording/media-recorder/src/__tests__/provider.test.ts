// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import type { RecordingSession, RecordingStartResult } from '@molecule/app-audio-recording'

import { provider } from '../index.js'

class Recorder extends EventTarget {
  static instances: Recorder[] = []
  static startFailure: Error | undefined
  static isTypeSupported = vi.fn((mime: string) => mime === 'audio/ogg;codecs=opus')

  readonly mimeType: string
  state: RecordingState = 'inactive'
  stop = vi.fn(() => {
    this.state = 'inactive'
  })

  constructor(
    _stream: MediaStream,
    readonly options?: MediaRecorderOptions,
  ) {
    super()
    if (options?.mimeType && !Recorder.isTypeSupported(options.mimeType)) {
      throw new DOMException('Unsupported format', 'NotSupportedError')
    }
    this.mimeType = options?.mimeType ?? 'audio/mp4'
    Recorder.instances.push(this)
  }

  start(): void {
    if (Recorder.startFailure) throw Recorder.startFailure
    this.state = 'recording'
  }

  pause(): void {
    this.state = 'paused'
  }

  resume(): void {
    this.state = 'recording'
  }

  finish(): void {
    this.state = 'inactive'
    const data = new Blob(['bytes'], { type: this.mimeType })
    this.dispatchEvent(Object.assign(new Event('dataavailable'), { data }))
    this.dispatchEvent(new Event('stop'))
  }
}

const trackStop = vi.fn()
const stream = { getTracks: () => [{ stop: trackStop }] }
const getUserMedia = vi.fn(async () => stream)

/** Reads a started session after asserting that acquisition succeeded. */
function sessionOf(result: RecordingStartResult): RecordingSession {
  expect(result.status).toBe('started')
  if (result.status !== 'started') throw new Error('Expected an active recording')
  return result.session
}

beforeEach(() => {
  Recorder.instances = []
  Recorder.startFailure = undefined
  vi.clearAllMocks()
  vi.stubGlobal('MediaRecorder', Recorder)
  vi.stubGlobal('navigator', { mediaDevices: { getUserMedia } })
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

it('negotiates unsupported preferences and returns the default encoding with the original bytes', async () => {
  const session = sessionOf(await provider.start({ mimeType: 'audio/unsupported' }))
  const [recorder] = Recorder.instances
  expect(Recorder.isTypeSupported).toHaveBeenCalledWith('audio/unsupported')
  expect(recorder).toBeDefined()
  expect(recorder.options).toBeUndefined()

  session.stop()
  recorder?.finish()
  const result = await session.result
  expect(result.status).toBe('recorded')
  if (result.status !== 'recorded') throw new Error('Expected recorded audio')
  const { blob, mimeType, file } = result.recording
  const form = new FormData()
  file.appendTo(form, 'clip')
  const part = form.get('clip')
  expect(mimeType).toBe('audio/mp4')
  expect(blob.type).toBe(mimeType)
  expect(file).toMatchObject({ name: 'recording.m4a', type: mimeType, size: 5 })
  expect(Array.from(new Uint8Array(await blob.arrayBuffer()))).toEqual([98, 121, 116, 101, 115])
  expect(Array.from(new Uint8Array(await file.arrayBuffer()))).toEqual([98, 121, 116, 101, 115])
  expect(part).toBeInstanceOf(File)
  if (!(part instanceof File)) throw new Error('Expected a multipart file')
  expect(part.name).toBe(file.name)
  expect(Array.from(new Uint8Array(await part.arrayBuffer()))).toEqual([98, 121, 116, 101, 115])
  expect(trackStop).toHaveBeenCalledTimes(1)
})

it('honors a supported preference and finalizes when the browser ends recording', async () => {
  const mimeType = 'audio/ogg;codecs=opus'
  const session = sessionOf(await provider.start({ mimeType }))
  const [recorder] = Recorder.instances
  expect(recorder?.options).toEqual({ mimeType })

  recorder?.finish()
  session.stop()

  await expect(session.result).resolves.toMatchObject({
    status: 'recorded',
    recording: { mimeType },
  })
  expect(recorder?.stop).not.toHaveBeenCalled()
  expect(trackStop).toHaveBeenCalledTimes(1)
})

it('excludes pauses and freezes duration before waiting for final data', async () => {
  vi.useFakeTimers({ toFake: ['performance'] })
  const session = sessionOf(await provider.start())
  const [recorder] = Recorder.instances

  vi.advanceTimersByTime(1200)
  session.pause()
  vi.advanceTimersByTime(4000)
  expect(session.getDurationSeconds()).toBeCloseTo(1.2)
  session.resume()
  vi.advanceTimersByTime(1000)
  session.stop()
  vi.advanceTimersByTime(3000)
  session.stop()
  expect(session.getDurationSeconds()).toBeCloseTo(2.2)
  expect(recorder?.stop).toHaveBeenCalledTimes(1)

  recorder?.finish()
  await expect(session.result).resolves.toMatchObject({
    status: 'recorded',
    recording: { durationSeconds: 2 },
  })
})

it('distinguishes a denied microphone from a recorder startup failure and releases the latter', async () => {
  const denied = new DOMException('Permission denied', 'NotAllowedError')
  getUserMedia.mockRejectedValueOnce(denied)
  await expect(provider.start()).resolves.toEqual({
    status: 'error',
    error: { code: 'permission-denied', cause: denied },
  })

  const cause = new Error('Encoder could not start')
  Recorder.startFailure = cause
  await expect(provider.start()).resolves.toEqual({
    status: 'error',
    error: { code: 'start-failed', cause },
  })
  expect(trackStop).toHaveBeenCalledTimes(1)
})

it('releases a stream granted after acquisition was cancelled', async () => {
  const controller = new AbortController()
  const result = provider.start({ signal: controller.signal })
  controller.abort()

  await expect(result).resolves.toEqual({ status: 'discarded' })
  expect(trackStop).toHaveBeenCalledTimes(1)
  expect(Recorder.instances).toHaveLength(0)
})

it('releases the microphone on a recorder error and ignores a later stop event', async () => {
  const session = sessionOf(await provider.start())
  const [recorder] = Recorder.instances
  const cause = new Error('Encoder failed')
  recorder?.dispatchEvent(Object.assign(new Event('error'), { error: cause }))
  recorder?.finish()

  await expect(session.result).resolves.toEqual({
    status: 'error',
    error: { code: 'recording-failed', cause },
  })
  expect(trackStop).toHaveBeenCalledTimes(1)
})

it('can discard while final data is pending', async () => {
  const session = sessionOf(await provider.start())
  const [recorder] = Recorder.instances
  session.stop()
  await session.discard()
  recorder?.finish()

  await expect(session.result).resolves.toEqual({ status: 'discarded' })
  expect(trackStop).toHaveBeenCalledTimes(1)
})
