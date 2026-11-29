import type { RecorderState, RecordingEvents, RecordingOptions } from 'expo-audio'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { RecordingSession } from '@molecule/app-audio-recording'

import { provider } from '../provider.js'

const sdk = vi.hoisted(() => {
  type StatusListener = RecordingEvents['recordingStatusUpdate']
  let stillActiveInBackground = false
  const lifecycle = new Set<(state: 'active' | 'background') => void>()
  const platform = { OS: 'ios' }
  const deletion = vi.fn<(uri: string, options: { idempotent: boolean }) => Promise<void>>()
  const permission = vi.fn<() => Promise<{ granted: boolean }>>()
  const audioMode = vi.fn(async (mode: { shouldPlayInBackground?: boolean }) => {
    stillActiveInBackground = mode.shouldPlayInBackground ?? false
  })
  const appState = {
    currentState: 'active',
    addEventListener: vi.fn(
      (_event: string, listener: (state: 'active' | 'background') => void) => {
        lifecycle.add(listener)
        return { remove: () => lifecycle.delete(listener) }
      },
    ),
  }

  const construct = vi.fn<(options: Partial<RecordingOptions>) => void>()
  const recorders: Recorder[] = []
  let rejectPreparation = false

  class Recorder {
    readonly statusListeners = new Set<StatusListener>()
    readonly uri = 'file:///recording-test.m4a'
    readonly status: RecorderState = {
      canRecord: false,
      isRecording: false,
      durationMillis: 0,
      mediaServicesDidReset: false,
      url: this.uri,
    }
    private startMillis = 0
    paused = false

    constructor(readonly options: Partial<RecordingOptions>) {
      construct(options)
      if (rejectPreparation) this.prepareToRecordAsync.mockResolvedValueOnce(undefined)
      recorders.push(this)
    }

    prepareToRecordAsync = vi.fn(async () => {
      this.status.canRecord = true
    })
    getStatus = (): RecorderState => ({
      ...this.status,
      durationMillis:
        this.status.durationMillis + (this.status.isRecording ? Date.now() - this.startMillis : 0),
    })
    record = vi.fn(() => {
      this.startMillis = Date.now()
      this.status.isRecording = true
      this.paused = false
    })
    pause = vi.fn(() => {
      this.status.durationMillis = this.getStatus().durationMillis
      this.status.isRecording = false
      this.paused = true
    })
    stop = vi.fn(async () => {
      this.status.isRecording = false
      this.status.durationMillis = 0
      this.emitFinished()
    })
    release = vi.fn(() => {
      this.status.isRecording = false
      this.paused = false
    })
    addListener = vi.fn((_event: string, listener: StatusListener) => {
      this.statusListeners.add(listener)
      return { remove: () => this.statusListeners.delete(listener) }
    })
    emitFinished(hasError = false): void {
      for (const listener of this.statusListeners) {
        listener({
          id: 1,
          isFinished: true,
          hasError,
          error: hasError ? 'Encoder failed' : null,
          url: hasError ? null : this.uri,
        })
      }
    }
  }

  const changeAppState = (state: 'active' | 'background'): void => {
    appState.currentState = state
    if (platform.OS === 'android' && !stillActiveInBackground) {
      for (const recorder of recorders) {
        if (state === 'background' && recorder.status.isRecording) recorder.pause()
        if (state === 'active' && recorder.paused) recorder.record()
      }
    }
    for (const listener of lifecycle) listener(state)
  }

  return {
    appState,
    audioMode,
    changeAppState,
    construct,
    deletion,
    lifecycle,
    permission,
    platform,
    Recorder,
    recorders,
    rejectPreparation(value: boolean) {
      rejectPreparation = value
    },
  }
})

vi.mock('expo-audio', () => ({
  AudioModule: { AudioRecorder: sdk.Recorder },
  RecordingPresets: {
    HIGH_QUALITY: {
      extension: '.m4a',
      sampleRate: 44100,
      numberOfChannels: 2,
      bitRate: 128000,
      ios: { outputFormat: 'aac ', audioQuality: 127 },
      android: { outputFormat: 'mpeg4', audioEncoder: 'aac' },
    },
  },
  setAudioModeAsync: sdk.audioMode,
  requestRecordingPermissionsAsync: sdk.permission,
}))
vi.mock('expo-file-system', () => ({ deleteAsync: sdk.deletion }))
vi.mock('react-native', () => ({ AppState: sdk.appState, Platform: sdk.platform }))

const audioBytes = new Uint8Array([0, 0, 0, 16, 102, 116, 121, 112, 255, 128, 19, 0])
const requests: Request[] = []

/** Simulates RN's native file response with an opaque byte-backed Blob. */
class NativeBlob {
  private constructor(
    readonly nativeBytes: Uint8Array<ArrayBuffer>,
    private readonly mime: string,
  ) {}

  static read(bytes = audioBytes): NativeBlob {
    return new NativeBlob(bytes, '')
  }

  get size(): number {
    return this.nativeBytes.length
  }

  get type(): string {
    return this.mime
  }

  slice(start = 0, end = this.size, mime = ''): NativeBlob {
    return new NativeBlob(this.nativeBytes.slice(start, end), mime)
  }
}

/** Models the Android local Blob handler, which has no HTTP status. */
class Request {
  readonly status = 0
  responseType = ''
  response: unknown
  onload?: () => void
  onloadend?: () => void
  onabort?: () => void
  method = ''
  uri = ''
  static reads = true

  open(method: string, uri: string): void {
    this.method = method
    this.uri = uri
  }

  send(): void {
    requests.push(this)
    if (!Request.reads) return
    this.response = this.responseType === 'blob' ? NativeBlob.read() : this.uri
    this.onload?.()
    this.onloadend?.()
  }

  abort(): void {
    this.onabort?.()
    this.onloadend?.()
  }
}

class Reader {
  onload?: () => void
  result?: ArrayBuffer
  readAsArrayBuffer(blob: NativeBlob): void {
    this.result = blob.nativeBytes.slice().buffer
    this.onload?.()
  }
}

/** Applies the same object spread as RN FormData.getParts for a file part. */
class NativeForm {
  readonly parts: unknown[] = []
  append(field: string, value: { name: string; type: string; uri: string }): void {
    this.parts.push({ ...value, field })
  }
}

async function start(): Promise<RecordingSession> {
  const result = await provider.start()
  expect(result.status).toBe('started')
  if (result.status !== 'started') throw new Error('Recording did not start.')
  return result.session
}

beforeEach(() => {
  vi.clearAllMocks()
  sdk.permission.mockReset().mockResolvedValue({ granted: true })
  sdk.deletion.mockReset().mockResolvedValue(undefined)
  sdk.rejectPreparation(false)
  sdk.platform.OS = 'ios'
  sdk.appState.currentState = 'active'
  sdk.lifecycle.clear()
  sdk.recorders.length = 0
  requests.length = 0
  Request.reads = true
  vi.setSystemTime(1000)
  vi.stubGlobal('Blob', NativeBlob)
  vi.stubGlobal('XMLHttpRequest', Request)
  vi.stubGlobal('FileReader', Reader)
  vi.stubGlobal('FormData', NativeForm)
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe('Expo recording provider', () => {
  it('requests permission on start and leaves audio mode and hardware alone on denial', async () => {
    sdk.permission.mockResolvedValueOnce({ granted: false })
    expect(sdk.permission).not.toHaveBeenCalled()
    expect(await provider.start()).toEqual({
      status: 'error',
      error: { code: 'permission-denied' },
    })
    expect(sdk.permission).toHaveBeenCalledOnce()
    expect(sdk.audioMode).not.toHaveBeenCalled()
    expect(sdk.construct).not.toHaveBeenCalled()
  })

  it.each([
    [
      'ios',
      { outputFormat: 'aac ', audioQuality: 127 },
      { playsInSilentMode: true, allowsRecording: true },
    ],
    ['android', { outputFormat: 'mpeg4', audioEncoder: 'aac' }, { shouldPlayInBackground: true }],
  ])(
    'configures %s and prepares the selected AAC recorder before record',
    async (platform, options, mode) => {
      sdk.platform.OS = platform
      const session = await start()
      const [recorder] = sdk.recorders

      expect(recorder.options).toEqual({
        extension: '.m4a',
        sampleRate: 44100,
        numberOfChannels: 2,
        bitRate: 128000,
        ...options,
      })
      expect(sdk.audioMode).toHaveBeenNthCalledWith(1, mode)
      expect(sdk.permission).toHaveBeenCalledBefore(sdk.audioMode)
      expect(sdk.audioMode).toHaveBeenCalledBefore(sdk.construct)
      expect(recorder.prepareToRecordAsync).toHaveBeenCalledBefore(recorder.record)

      await session.discard()
      expect(sdk.audioMode).toHaveBeenNthCalledWith(2, {
        allowsRecording: false,
        shouldPlayInBackground: false,
      })
    },
  )

  it('releases a recorder that prepares without canRecord and then admits a retry', async () => {
    sdk.platform.OS = 'android'
    sdk.rejectPreparation(true)
    const failed = await provider.start()
    if (failed.status === 'started') await failed.session.discard()
    expect(failed).toMatchObject({ status: 'error', error: { code: 'start-failed' } })
    expect(sdk.recorders[0].record).not.toHaveBeenCalled()
    expect(sdk.recorders[0].release).toHaveBeenCalledOnce()
    expect(sdk.deletion).toHaveBeenCalledWith(sdk.recorders[0].uri, { idempotent: true })

    sdk.rejectPreparation(false)
    await (await start()).discard()
  })

  it('serializes microphone requests and abandons permission granted after abort', async () => {
    const abort = new AbortController()
    let grant: (permission: { granted: boolean }) => void = () => {
      throw new Error('Permission was not requested.')
    }
    sdk.permission.mockReturnValueOnce(
      new Promise((resolve) => {
        grant = resolve
      }),
    )
    const pending = provider.start({ signal: abort.signal })
    sdk.permission.mockResolvedValue({ granted: false })
    const other = await provider.start()
    abort.abort()
    grant({ granted: true })
    const original = await pending
    if (original.status === 'started') await original.session.discard()

    expect(other).toMatchObject({ status: 'error', error: { code: 'start-failed' } })
    expect(original).toEqual({ status: 'discarded' })
    expect(sdk.permission).toHaveBeenCalledOnce()
    expect(sdk.audioMode).not.toHaveBeenCalled()
    expect(sdk.construct).not.toHaveBeenCalled()
  })

  it('does not acquire a microphone while the app is backgrounded', async () => {
    sdk.platform.OS = 'android'
    sdk.changeAppState('background')
    const result = await provider.start()
    if (result.status === 'started') await result.session.discard()
    expect(result).toEqual({ status: 'discarded' })
    expect(sdk.permission).not.toHaveBeenCalled()
  })

  it('keeps a user pause across Android foreground and excludes paused time', async () => {
    sdk.platform.OS = 'android'
    const session = await start()
    const [recorder] = sdk.recorders
    vi.setSystemTime(2300)
    session.pause()
    vi.setSystemTime(4300)
    sdk.changeAppState('background')
    sdk.changeAppState('active')
    const runsWhilePaused = recorder.record.mock.calls.length
    const durationWhilePaused = session.getDurationSeconds()
    vi.setSystemTime(5300)
    session.resume()
    vi.setSystemTime(6400)
    session.stop()
    const result = await session.result

    expect(runsWhilePaused).toBe(1)
    expect(recorder.record).toHaveBeenCalledTimes(2)
    expect(durationWhilePaused).toBe(1.3)
    expect(result).toMatchObject({ status: 'recorded', recording: { durationSeconds: 2 } })
  })

  it('resumes an active Android recording after a background pause', async () => {
    sdk.platform.OS = 'android'
    const session = await start()
    const [recorder] = sdk.recorders
    vi.setSystemTime(1700)
    sdk.changeAppState('background')
    const wasRecordingInBackground = recorder.status.isRecording
    vi.setSystemTime(5700)
    const duration = session.getDurationSeconds()
    sdk.changeAppState('active')
    const wasRecordingAfterForeground = recorder.status.isRecording
    await session.discard()

    expect(wasRecordingInBackground).toBe(false)
    expect(duration).toBe(0.7)
    expect(wasRecordingAfterForeground).toBe(true)
  })

  it('finalizes once and captures native duration before stop resets it', async () => {
    const session = await start()
    const [recorder] = sdk.recorders
    vi.setSystemTime(4200)

    session.stop()
    session.stop()
    const result = await session.result
    recorder.emitFinished()

    expect(result).toMatchObject({ status: 'recorded', recording: { durationSeconds: 3 } })
    expect(recorder.stop).toHaveBeenCalledOnce()
    expect(recorder.release).toHaveBeenCalledOnce()
    expect(requests).toHaveLength(1)
  })

  it('delivers genuine bytes and both legacy and portable multipart parts', async () => {
    const session = await start()
    const [recorder] = sdk.recorders
    vi.setSystemTime(2000)
    session.stop()
    recorder.emitFinished()
    const result = await session.result

    expect(result.status).toBe('recorded')
    if (result.status !== 'recorded') throw new Error('Missing recording.')
    const { blob, file, mimeType } = result.recording
    expect(requests[0]).toMatchObject({ uri: recorder.uri, responseType: 'blob', method: 'GET' })
    expect(blob).toBeInstanceOf(NativeBlob)
    expect(blob.size).toBe(audioBytes.length)
    expect(blob.type).toBe('audio/mp4')
    expect(mimeType).toBe('audio/mp4')
    expect(await blob.arrayBuffer()).toEqual(audioBytes.buffer)
    expect(await blob.bytes()).toEqual(audioBytes)
    expect(await blob.slice(-3, -1).bytes()).toEqual(audioBytes.slice(-3, -1))
    const stream = blob.stream().getReader()
    expect(await stream.read()).toEqual({ done: false, value: audioBytes })
    expect(await stream.read()).toEqual({ done: true, value: undefined })
    expect(await blob.text()).toBe(new TextDecoder().decode(audioBytes))
    expect(await file.arrayBuffer()).toEqual(audioBytes.buffer)
    expect(file).toMatchObject({
      name: 'recording-test.m4a',
      type: 'audio/mp4',
      size: audioBytes.length,
    })

    const legacy = new FormData()
    legacy.append('audio', blob)
    const portable = new FormData()
    file.appendTo(portable, 'audio')
    expect(legacy).toEqual(portable)
    expect(portable).toEqual({
      parts: [{ field: 'audio', uri: recorder.uri, name: 'recording-test.m4a', type: 'audio/mp4' }],
    })
    expect(sdk.deletion).not.toHaveBeenCalled()
    expect(recorder.stop).not.toHaveBeenCalled()
  })

  it('releases the microphone and deletes the cache file on an encoder failure', async () => {
    const session = await start()
    const [recorder] = sdk.recorders
    recorder.emitFinished(true)
    const result = await session.result

    expect(result).toMatchObject({ status: 'error', error: { code: 'recording-failed' } })
    expect(recorder.release).toHaveBeenCalledOnce()
    expect(sdk.deletion).toHaveBeenCalledWith(recorder.uri, { idempotent: true })
    expect(requests).toHaveLength(0)
  })

  it('stops a paused iOS recorder before releasing it on discard', async () => {
    const session = await start()
    const [recorder] = sdk.recorders
    session.pause()
    await session.discard()

    expect(await session.result).toEqual({ status: 'discarded' })
    expect(recorder.stop).toHaveBeenCalledOnce()
    expect(recorder.stop).toHaveBeenCalledBefore(recorder.release)
    expect(recorder.release).toHaveBeenCalledOnce()
    expect(sdk.deletion).toHaveBeenCalledWith(recorder.uri, { idempotent: true })
    expect(requests).toHaveLength(0)
  })

  it('discards an undelivered clip if canceled during its native byte read', async () => {
    Request.reads = false
    const session = await start()
    const [recorder] = sdk.recorders
    session.stop()
    await vi.waitFor(() => expect(requests).toHaveLength(1))
    await session.discard()

    expect(await session.result).toEqual({ status: 'discarded' })
    expect(recorder.release).toHaveBeenCalledOnce()
    expect(sdk.deletion).toHaveBeenCalledWith(recorder.uri, { idempotent: true })
    expect(sdk.lifecycle.size).toBe(0)
    expect(recorder.statusListeners.size).toBe(0)
  })

  it('throws clear errors from text() and stream() when RN lacks web globals', async () => {
    const session = await start()
    const [recorder] = sdk.recorders
    session.stop()
    recorder.emitFinished()
    const result = await session.result
    expect(result.status).toBe('recorded')
    if (result.status !== 'recorded') throw new Error('Missing recording.')

    vi.stubGlobal('TextDecoder', undefined)
    vi.stubGlobal('ReadableStream', undefined)
    try {
      await expect(result.recording.blob.text()).rejects.toThrow('TextDecoder is not available')
      expect(() => result.recording.blob.stream()).toThrow('ReadableStream is not available')
    } finally {
      vi.unstubAllGlobals()
    }
  })
})
