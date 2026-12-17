/**
 * Tests for the Deepgram speech provider: request shapes, result mapping,
 * configuration, errors, retries and failure telemetry. `fetch` is mocked;
 * no network calls are made.
 *
 * @module
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { TTSAudioFormat } from '@molecule/api-ai-speech'
import { trackBondFailure } from '@molecule/api-analytics'

import { DeepgramApiError } from '../errors.js'
import { createProvider, provider } from '../provider.js'
import {
  audioResponse,
  conversation,
  jsonResponse,
  listenBody,
  mockFetch,
  requestAt,
  sampleAudio,
} from './helpers.js'

vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackBondFailure: vi.fn(),
}))

const ENV_KEYS = ['DEEPGRAM_API_KEY', 'DEEPGRAM_BASE_URL'] as const
const savedEnv: Partial<Record<(typeof ENV_KEYS)[number], string>> = {}

/**
 * Awaits a promise that must reject and returns its error.
 *
 * @param promise - The promise.
 * @returns The rejection value.
 */
async function rejectionOf(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise
  } catch (error) {
    return error
  }
  throw new Error('expected the promise to reject')
}

/**
 * Awaits a promise that must reject with a `DeepgramApiError`.
 *
 * @param promise - The promise.
 * @returns The error.
 */
async function apiErrorOf(promise: Promise<unknown>): Promise<DeepgramApiError> {
  const error = await rejectionOf(promise)
  if (!(error instanceof DeepgramApiError))
    throw new Error(`expected DeepgramApiError, got ${String(error)}`)
  return error
}

beforeEach(() => {
  vi.resetAllMocks()
  vi.stubGlobal('fetch', mockFetch)
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key]
    delete process.env[key]
  }
  process.env.DEEPGRAM_API_KEY = 'test-key'
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  for (const key of ENV_KEYS) {
    const value = savedEnv[key]
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
})

describe('provider export', () => {
  it('is the deepgram provider with the capabilities Deepgram serves', () => {
    expect(provider.name).toBe('deepgram')
    expect(typeof provider.synthesize).toBe('function')
    expect(typeof provider.transcribe).toBe('function')
    expect(typeof provider.diarize).toBe('function')
    expect(typeof provider.listVoices).toBe('function')
    expect(provider.translate).toBeUndefined()
    expect(provider.synthesizeSpeech).toBeUndefined()
    expect(provider.synthesizeStream).toBeUndefined()
    expect(provider.transcribeStream).toBeUndefined()
  })

  it('reads the API key at call time, not at import time', async () => {
    process.env.DEEPGRAM_API_KEY = 'set-after-import'
    mockFetch.mockResolvedValueOnce(jsonResponse(200, listenBody({ transcript: 'hi' })))

    await provider.transcribe({ audio: sampleAudio })

    expect(requestAt().headers.get('authorization')).toBe('Token set-after-import')
  })

  it('works with destructured methods (no `this` binding)', async () => {
    const { transcribe } = createProvider()
    mockFetch.mockResolvedValueOnce(jsonResponse(200, listenBody({ transcript: 'hi' })))

    await expect(transcribe({ audio: sampleAudio })).resolves.toMatchObject({ text: 'hi' })
  })

  it.each([-1, 1.5, Number.NaN])('rejects maxRetries %s', (maxRetries) => {
    expect(() => createProvider({ maxRetries })).toThrow(TypeError)
  })
})

describe('transcribe()', () => {
  it('POSTs the audio to /listen with token auth and the default query', async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse(200, listenBody(conversation)))

    const result = await createProvider().transcribe({ audio: sampleAudio })

    const { url, init, headers } = requestAt()
    expect(mockFetch).toHaveBeenCalledTimes(1)
    expect(`${url.origin}${url.pathname}`).toBe('https://api.deepgram.com/v1/listen')
    expect([...url.searchParams]).toEqual([
      ['model', 'nova-3'],
      ['smart_format', 'true'],
      ['detect_language', 'true'],
      ['utterances', 'true'],
    ])
    expect(init.method).toBe('POST')
    expect(init.redirect).toBe('error')
    expect(headers.get('authorization')).toBe('Token test-key')
    expect(headers.get('content-type')).toBe('deepgram/audio+video')
    expect(init.body).toBeInstanceOf(Uint8Array)
    expect([...(init.body as Uint8Array)]).toEqual([...sampleAudio])

    expect(result).toEqual({
      text: 'Hello there. Hi!',
      language: 'en',
      duration: 2,
      words: [
        { word: 'Hello', start: 0.08, end: 0.4 },
        { word: 'there.', start: 0.42, end: 0.9 },
        { word: 'Hi!', start: 1.5, end: 1.8 },
      ],
      segments: [
        { id: 0, start: 0.08, end: 0.9, text: 'Hello there.' },
        { id: 1, start: 1.5, end: 1.8, text: 'Hi!' },
      ],
    })
  })

  it('sends a named language instead of detection and reports it back', async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse(200, listenBody({ transcript: 'hola' })))

    const result = await createProvider().transcribe({
      audio: sampleAudio,
      language: 'es',
      responseFormat: 'json',
    })

    const { searchParams } = requestAt().url
    expect(searchParams.get('language')).toBe('es')
    expect(searchParams.has('detect_language')).toBe(false)
    expect(result).toEqual({ text: 'hola', language: 'es', duration: 3.5 })
  })

  it('sends prompt terms as repeated keyterm params on Nova-3', async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse(200, listenBody({ transcript: 'x' })))

    await createProvider().transcribe({
      audio: sampleAudio,
      prompt: 'Molecule, customer service;\n Deepgram ,,',
    })

    const { url } = requestAt()
    expect(url.searchParams.getAll('keyterm')).toEqual(['Molecule', 'customer service', 'Deepgram'])
    expect(url.search).toContain('keyterm=customer+service')
    expect(url.searchParams.has('keywords')).toBe(false)
  })

  it('sends prompt terms as keywords on older models', async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse(200, listenBody({ transcript: 'x' })))

    await createProvider().transcribe({ audio: sampleAudio, model: 'nova-2', prompt: 'Molecule' })

    const { searchParams } = requestAt().url
    expect(searchParams.get('model')).toBe('nova-2')
    expect(searchParams.getAll('keywords')).toEqual(['Molecule'])
    expect(searchParams.has('keyterm')).toBe(false)
  })

  it('ignores temperature, maxSpeakers and filename', async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse(200, listenBody({ transcript: 'x' })))

    await createProvider().transcribe({
      audio: sampleAudio,
      temperature: 0.2,
      maxSpeakers: 2,
      filename: 'note.webm',
    })

    expect([...requestAt().url.searchParams.keys()]).toEqual([
      'model',
      'smart_format',
      'detect_language',
      'utterances',
    ])
    expect(requestAt().headers.get('content-type')).toBe('deepgram/audio+video')
  })

  it('returns only text for responseFormat text, without utterances or a diarizer', async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse(200, listenBody(conversation)))

    const result = await createProvider().transcribe({
      audio: sampleAudio,
      responseFormat: 'text',
      diarize: true,
    })

    const { searchParams } = requestAt().url
    expect(searchParams.has('utterances')).toBe(false)
    expect(searchParams.has('diarize_model')).toBe(false)
    expect(result).toEqual({ text: 'Hello there. Hi!' })
  })

  it('returns words only for timestampGranularity word', async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse(200, listenBody(conversation)))

    const result = await createProvider().transcribe({
      audio: sampleAudio,
      timestampGranularity: 'word',
    })

    expect(requestAt().url.searchParams.has('utterances')).toBe(false)
    expect(result.words).toHaveLength(3)
    expect(result.segments).toBeUndefined()
  })

  it('returns segments only for timestampGranularity segment', async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse(200, listenBody(conversation)))

    const result = await createProvider().transcribe({
      audio: sampleAudio,
      responseFormat: 'json',
      timestampGranularity: 'segment',
    })

    expect(requestAt().url.searchParams.get('utterances')).toBe('true')
    expect(result.segments).toHaveLength(2)
    expect(result.words).toBeUndefined()
  })

  it('labels speakers speaker_0, speaker_1 by who speaks first when diarizing', async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse(200, listenBody(conversation)))

    const result = await createProvider().transcribe({
      audio: sampleAudio,
      responseFormat: 'json',
      diarize: true,
    })

    expect(requestAt().url.searchParams.get('diarize_model')).toBe('latest')
    expect(requestAt().url.searchParams.has('diarize')).toBe(false)
    expect(result.words?.map((word) => word.speaker)).toEqual([
      'speaker_0',
      'speaker_0',
      'speaker_1',
    ])
    expect(result.segments?.map((segment) => segment.speaker)).toEqual(['speaker_0', 'speaker_1'])
  })

  it('uses the configured diarizer and omits speaker fields Deepgram did not label', async () => {
    mockFetch.mockResolvedValueOnce(
      jsonResponse(
        200,
        listenBody({ transcript: 'hi', words: [{ word: 'hi', start: 0, end: 1 }] }),
      ),
    )

    const result = await createProvider({ diarizeModel: 'v2' }).transcribe({
      audio: sampleAudio,
      diarize: true,
    })

    expect(requestAt().url.searchParams.get('diarize_model')).toBe('v2')
    expect(result.words).toEqual([{ word: 'hi', start: 0, end: 1 }])
  })

  it('builds SRT captions from the utterances', async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse(200, listenBody(conversation)))

    const result = await createProvider().transcribe({ audio: sampleAudio, responseFormat: 'srt' })

    expect(requestAt().url.searchParams.get('utterances')).toBe('true')
    expect(result).toEqual({
      text:
        '1\n00:00:00,080 --> 00:00:00,900\nHello there.\n\n' +
        '2\n00:00:01,500 --> 00:00:01,800\nHi!\n',
    })
  })

  it('builds WebVTT captions with escaped text and speaker voice tags', async () => {
    mockFetch.mockResolvedValueOnce(
      jsonResponse(
        200,
        listenBody({
          ...conversation,
          utterances: [
            { start: 0.08, end: 0.9, transcript: 'Call AT&T <now>', speaker: 1 },
            { start: 1.5, end: 1.8, transcript: 'Hi!', speaker: 0 },
          ],
        }),
      ),
    )

    const result = await createProvider().transcribe({
      audio: sampleAudio,
      responseFormat: 'vtt',
      diarize: true,
    })

    expect(result.text).toBe(
      'WEBVTT\n\n' +
        '00:00:00.080 --> 00:00:00.900\n<v speaker_0>Call AT&amp;T &lt;now&gt;\n\n' +
        '00:00:01.500 --> 00:00:01.800\n<v speaker_1>Hi!\n',
    )
  })

  it('returns empty captions for silence', async () => {
    mockFetch
      .mockResolvedValueOnce(jsonResponse(200, listenBody({ transcript: '', utterances: [] })))
      .mockResolvedValueOnce(jsonResponse(200, listenBody({ transcript: '', utterances: [] })))
    const p = createProvider()

    await expect(p.transcribe({ audio: sampleAudio, responseFormat: 'srt' })).resolves.toEqual({
      text: '',
    })
    await expect(p.transcribe({ audio: sampleAudio, responseFormat: 'vtt' })).resolves.toEqual({
      text: 'WEBVTT\n',
    })
  })

  it('honors smartFormat: false and detectLanguage: false', async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse(200, listenBody({ transcript: 'x' })))

    await createProvider({ smartFormat: false, detectLanguage: false }).transcribe({
      audio: sampleAudio,
      responseFormat: 'json',
    })

    expect([...requestAt().url.searchParams]).toEqual([['model', 'nova-3']])
  })

  it('uploads exactly the bytes of a pooled Buffer view', async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse(200, listenBody({ transcript: 'x' })))
    const pooled = Buffer.from('abcdefgh').subarray(2, 6)

    await createProvider().transcribe({ audio: pooled })

    const body = requestAt().init.body as Uint8Array
    expect(Buffer.from(body).toString()).toBe('cdef')
  })

  it('returns an empty transcript for zero bytes of audio without a request', async () => {
    const result = await createProvider().transcribe({ audio: new Uint8Array() })

    expect(mockFetch).not.toHaveBeenCalled()
    expect(result).toEqual({ text: '', words: [], segments: [] })
  })

  it('reads float-string times and an empty channel list', async () => {
    mockFetch
      .mockResolvedValueOnce(
        jsonResponse(
          200,
          listenBody({ transcript: 'hi', words: [{ word: 'hi', start: '0.5', end: '0.75' }] }),
        ),
      )
      .mockResolvedValueOnce(jsonResponse(200, { metadata: {}, results: { channels: [] } }))
    const p = createProvider()

    await expect(
      p.transcribe({ audio: sampleAudio, timestampGranularity: 'word' }),
    ).resolves.toMatchObject({ words: [{ word: 'hi', start: 0.5, end: 0.75 }] })
    await expect(p.transcribe({ audio: sampleAudio })).resolves.toEqual({
      text: '',
      words: [],
      segments: [],
    })
  })

  it('throws INVALID_RESPONSE for a 200 that is not JSON, and tracks it', async () => {
    mockFetch.mockResolvedValueOnce(new Response('<html>proxy</html>', { status: 200 }))

    const error = await apiErrorOf(createProvider().transcribe({ audio: sampleAudio }))

    expect(error.code).toBe('INVALID_RESPONSE')
    expect(error.status).toBe(200)
    expect(trackBondFailure).toHaveBeenCalledExactlyOnceWith({
      bond: 'ai-speech-deepgram',
      operation: 'transcribe',
      error: { name: 'DeepgramInvalidResponse' },
      detail: 'INVALID_RESPONSE',
    })
  })

  it('throws INVALID_RESPONSE for JSON without a results object', async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse(200, { request_id: 'abc' }))

    const error = await apiErrorOf(createProvider().transcribe({ audio: sampleAudio }))

    expect(error.code).toBe('INVALID_RESPONSE')
    expect(error.message).toContain('no results object')
  })
})

describe('synthesize()', () => {
  it('POSTs the text to /speak with the default voice and mp3', async () => {
    mockFetch.mockResolvedValueOnce(audioResponse([0xff, 0xfb, 0x90, 0x00]))

    const result = await createProvider().synthesize({ input: 'Hello world' })

    const { url, init, headers } = requestAt()
    expect(`${url.origin}${url.pathname}`).toBe('https://api.deepgram.com/v1/speak')
    expect([...url.searchParams]).toEqual([
      ['model', 'aura-2-thalia-en'],
      ['encoding', 'mp3'],
    ])
    expect(init.method).toBe('POST')
    expect(init.redirect).toBe('error')
    expect(headers.get('authorization')).toBe('Token test-key')
    expect(headers.get('content-type')).toBe('application/json')
    expect(JSON.parse(String(init.body))).toEqual({ text: 'Hello world' })
    expect(result.audio).toBeInstanceOf(Uint8Array)
    expect([...result.audio]).toEqual([0xff, 0xfb, 0x90, 0x00])
    expect(result.contentType).toBe('audio/mpeg')
  })

  it.each([
    [{ voice: 'aura-2-zeus-en' }, 'aura-2-zeus-en'],
    [{ model: 'aura-2-luna-en' }, 'aura-2-luna-en'],
    [{ voice: 'aura-2-zeus-en', model: 'aura-2-luna-en' }, 'aura-2-zeus-en'],
  ])('picks the voice model from %o', async (choice, expected) => {
    mockFetch.mockResolvedValueOnce(audioResponse([1]))

    await createProvider().synthesize({ input: 'Hi', ...choice })

    expect(requestAt().url.searchParams.get('model')).toBe(expected)
  })

  it('uses the configured default voice and format', async () => {
    mockFetch.mockResolvedValueOnce(audioResponse([1], 'audio/flac'))

    const result = await createProvider({
      defaultVoice: 'aura-2-celeste-es',
      defaultResponseFormat: 'flac',
    }).synthesize({ input: 'Hola' })

    expect([...requestAt().url.searchParams]).toEqual([
      ['model', 'aura-2-celeste-es'],
      ['encoding', 'flac'],
    ])
    expect(result.contentType).toBe('audio/flac')
  })

  it.each<[TTSAudioFormat, Array<[string, string]>, string]>([
    [
      'wav',
      [
        ['encoding', 'linear16'],
        ['container', 'wav'],
      ],
      'audio/wav',
    ],
    [
      'pcm',
      [
        ['encoding', 'linear16'],
        ['container', 'none'],
      ],
      'audio/pcm',
    ],
    ['opus', [['encoding', 'opus']], 'audio/ogg'],
    ['aac', [['encoding', 'aac']], 'audio/aac'],
  ])('maps %s to Deepgram output settings', async (format, params, contentType) => {
    mockFetch.mockResolvedValueOnce(audioResponse([1], null))

    const result = await createProvider().synthesize({ input: 'Hi', responseFormat: format })

    expect([...requestAt().url.searchParams].slice(1)).toEqual(params)
    expect(result.contentType).toBe(contentType)
  })

  it("prefers Deepgram's audio Content-Type and ignores a non-audio one", async () => {
    mockFetch
      .mockResolvedValueOnce(audioResponse([1], 'audio/wav; codecs=1'))
      .mockResolvedValueOnce(audioResponse([1], 'application/octet-stream'))
    const p = createProvider()

    await expect(p.synthesize({ input: 'Hi', responseFormat: 'wav' })).resolves.toMatchObject({
      contentType: 'audio/wav; codecs=1',
    })
    await expect(p.synthesize({ input: 'Hi', responseFormat: 'wav' })).resolves.toMatchObject({
      contentType: 'audio/wav',
    })
  })

  it('sends speed and ignores instructions', async () => {
    mockFetch.mockResolvedValueOnce(audioResponse([1]))

    await createProvider().synthesize({ input: 'Hi', speed: 1.2, instructions: 'whisper' })

    const { url, init } = requestAt()
    expect(url.searchParams.get('speed')).toBe('1.2')
    expect(url.search).not.toContain('whisper')
    expect(JSON.parse(String(init.body))).toEqual({ text: 'Hi' })
  })

  it('rejects empty input without a request or telemetry', async () => {
    await expect(createProvider().synthesize({ input: '   ' })).rejects.toThrow(TypeError)

    expect(mockFetch).not.toHaveBeenCalled()
    expect(trackBondFailure).not.toHaveBeenCalled()
  })

  it('rejects a format outside the core list (untyped callers)', async () => {
    const format: string = 'ogg'

    await expect(
      createProvider().synthesize({ input: 'Hi', responseFormat: format as TTSAudioFormat }),
    ).rejects.toThrow(/does not support responseFormat 'ogg'/)
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('explains the 2,000-character limit on a 413', async () => {
    mockFetch.mockResolvedValueOnce(
      jsonResponse(413, {
        err_code: 'PAYLOAD_TOO_LARGE',
        err_msg: 'Text too long',
        request_id: 'r1',
      }),
    )

    const error = await apiErrorOf(createProvider().synthesize({ input: 'x'.repeat(2001) }))

    expect(error.status).toBe(413)
    expect(error.message).toContain('at most 2,000 characters per request')
    expect(trackBondFailure).toHaveBeenCalledExactlyOnceWith({
      bond: 'ai-speech-deepgram',
      operation: 'synthesize',
      error: { name: 'DeepgramHttp413' },
      detail: 'PAYLOAD_TOO_LARGE',
    })
  })

  it('throws INVALID_RESPONSE for an empty audio body', async () => {
    mockFetch.mockResolvedValueOnce(audioResponse([]))

    const error = await apiErrorOf(createProvider().synthesize({ input: 'Hi' }))

    expect(error.code).toBe('INVALID_RESPONSE')
    expect(error.message).toContain('audio body is empty')
  })
})

describe('diarize()', () => {
  it('runs the diarizer without formatting and merges each speaker turn', async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse(200, listenBody(conversation)))

    const result = await createProvider().diarize({ audio: sampleAudio, maxSpeakers: 2 })

    expect([...requestAt().url.searchParams]).toEqual([
      ['model', 'nova-3'],
      ['detect_language', 'true'],
      ['diarize_model', 'latest'],
    ])
    expect(result).toEqual({
      segments: [
        { start: 0.08, end: 0.9, speaker: 'speaker_0' },
        { start: 1.5, end: 1.8, speaker: 'speaker_1' },
      ],
    })
  })

  it('throws NO_SPEAKER_LABELS when Deepgram returns words without speakers', async () => {
    mockFetch.mockResolvedValueOnce(
      jsonResponse(
        200,
        listenBody({ transcript: 'hi', words: [{ word: 'hi', start: 0, end: 1 }] }),
      ),
    )

    const error = await apiErrorOf(
      createProvider({ diarizeModel: 'v1' }).diarize({ audio: sampleAudio }),
    )

    expect(error.code).toBe('NO_SPEAKER_LABELS')
    expect(error.message).toContain('diarize_model=v1')
    expect(trackBondFailure).toHaveBeenCalledExactlyOnceWith({
      bond: 'ai-speech-deepgram',
      operation: 'diarize',
      error: { name: 'DeepgramNoSpeakerLabels' },
      detail: 'NO_SPEAKER_LABELS',
    })
  })

  it('returns no spans for silence', async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse(200, listenBody({ transcript: '' })))

    await expect(createProvider().diarize({ audio: sampleAudio })).resolves.toEqual({
      segments: [],
    })
  })

  it('returns no spans for zero bytes of audio without a request', async () => {
    await expect(createProvider().diarize({ audio: new Uint8Array() })).resolves.toEqual({
      segments: [],
    })
    expect(mockFetch).not.toHaveBeenCalled()
  })
})

describe('listVoices()', () => {
  it('GETs /models and maps the Aura voices', async () => {
    mockFetch.mockResolvedValueOnce(
      jsonResponse(200, {
        stt: [{ name: 'nova-3', canonical_name: 'nova-3' }],
        tts: [
          {
            name: 'zeus',
            canonical_name: 'aura-2-zeus-en',
            architecture: 'aura-2',
            languages: ['en', 'en-US'],
            version: '2025-04-07.0',
            uuid: '2baf189d-91ac-481d-b6d1-750888667b31',
            metadata: {
              accent: 'American',
              age: 'Adult',
              sample: 'https://static.deepgram.com/examples/Aura-2-zeus.wav',
              tags: ['masculine', 'deep'],
              use_cases: ['IVR'],
            },
          },
          { canonical_name: 'aura-asteria-en' },
          { name: 'no-canonical-name' },
          'not an object',
        ],
      }),
    )

    const voices = await createProvider().listVoices()

    const { url, init, headers } = requestAt()
    expect(url.href).toBe('https://api.deepgram.com/v1/models')
    expect(init.method).toBe('GET')
    expect(headers.get('authorization')).toBe('Token test-key')
    expect(voices).toEqual([
      {
        voiceId: 'aura-2-zeus-en',
        name: 'Zeus',
        category: 'aura-2',
        languages: ['en', 'en-US'],
        labels: { accent: 'American', age: 'Adult', tags: 'masculine, deep', use_cases: 'IVR' },
        previewUrl: 'https://static.deepgram.com/examples/Aura-2-zeus.wav',
      },
      { voiceId: 'aura-asteria-en', name: 'Aura-asteria-en' },
    ])
  })

  it('returns [] when the deployment lists no TTS models', async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse(200, { stt: [] }))

    await expect(createProvider().listVoices()).resolves.toEqual([])
  })

  it('throws INVALID_RESPONSE when the body is not a JSON object', async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse(200, 'nope'))

    const error = await apiErrorOf(createProvider().listVoices())

    expect(error.code).toBe('INVALID_RESPONSE')
  })
})

describe('configuration', () => {
  it.each([
    ['transcribe', () => createProvider().transcribe({ audio: sampleAudio })],
    ['transcribe (empty audio)', () => createProvider().transcribe({ audio: new Uint8Array() })],
    ['synthesize', () => createProvider().synthesize({ input: 'Hi' })],
    ['diarize', () => createProvider().diarize({ audio: sampleAudio })],
    ['listVoices', () => createProvider().listVoices()],
  ])('%s throws config.notConfigured when DEEPGRAM_API_KEY is missing', async (_name, call) => {
    delete process.env.DEEPGRAM_API_KEY

    const error = await rejectionOf(call())

    expect(error).toBeInstanceOf(Error)
    expect(error).toMatchObject({ statusCode: 503, errorKey: 'config.notConfigured' })
    expect(String(error)).toContain('DEEPGRAM_API_KEY is not set')
    expect(mockFetch).not.toHaveBeenCalled()
    expect(trackBondFailure).not.toHaveBeenCalled()
  })

  it('prefers config.apiKey over the env var', async () => {
    mockFetch.mockResolvedValueOnce(audioResponse([1]))

    await createProvider({ apiKey: 'from-config' }).synthesize({ input: 'Hi' })

    expect(requestAt().headers.get('authorization')).toBe('Token from-config')
  })

  it('re-reads the env var on every call', async () => {
    mockFetch.mockResolvedValueOnce(audioResponse([1])).mockResolvedValueOnce(audioResponse([1]))
    const p = createProvider()

    await p.synthesize({ input: 'Hi' })
    process.env.DEEPGRAM_API_KEY = 'rotated'
    await p.synthesize({ input: 'Hi' })

    expect(requestAt(0).headers.get('authorization')).toBe('Token test-key')
    expect(requestAt(1).headers.get('authorization')).toBe('Token rotated')
  })

  it('honors DEEPGRAM_BASE_URL (trailing slash trimmed)', async () => {
    process.env.DEEPGRAM_BASE_URL = 'https://api.eu.deepgram.com/v1/'
    mockFetch.mockResolvedValueOnce(jsonResponse(200, listenBody({ transcript: 'x' })))

    await createProvider().transcribe({ audio: sampleAudio })

    expect(requestAt().url.href.startsWith('https://api.eu.deepgram.com/v1/listen?')).toBe(true)
  })

  it('prefers config.baseUrl over DEEPGRAM_BASE_URL', async () => {
    process.env.DEEPGRAM_BASE_URL = 'https://api.eu.deepgram.com/v1'
    mockFetch.mockResolvedValueOnce(jsonResponse(200, { tts: [] }))

    await createProvider({ baseUrl: 'http://localhost:8080/v1' }).listVoices()

    expect(requestAt().url.href).toBe('http://localhost:8080/v1/models')
  })

  it.each(['not a url', 'ftp://deepgram.example/v1'])(
    'rejects the base URL %s without a request',
    async (baseUrl) => {
      await expect(createProvider({ baseUrl }).listVoices()).rejects.toThrow(TypeError)
      expect(mockFetch).not.toHaveBeenCalled()
      expect(trackBondFailure).not.toHaveBeenCalled()
    },
  )
})

describe('vendor errors and telemetry', () => {
  it('throws DeepgramApiError for a legacy error body, untagged for middleware', async () => {
    mockFetch.mockResolvedValueOnce(
      jsonResponse(401, {
        err_code: 'INVALID_AUTH',
        err_msg: 'Invalid credentials.',
        request_id: 'req-123',
      }),
    )

    const error = await apiErrorOf(createProvider().transcribe({ audio: sampleAudio }))

    expect(error.name).toBe('DeepgramApiError')
    expect(error.status).toBe(401)
    expect(error.code).toBe('INVALID_AUTH')
    expect(error.requestId).toBe('req-123')
    expect(error.body).toEqual({
      err_code: 'INVALID_AUTH',
      err_msg: 'Invalid credentials.',
      request_id: 'req-123',
    })
    expect(error.message).toBe('Deepgram API error 401 (INVALID_AUTH): Invalid credentials.')
    expect(error).not.toHaveProperty('statusCode')
    expect(error).not.toHaveProperty('errorKey')
    expect(trackBondFailure).toHaveBeenCalledExactlyOnceWith({
      bond: 'ai-speech-deepgram',
      operation: 'transcribe',
      error: { name: 'DeepgramHttp401' },
      detail: 'INVALID_AUTH',
    })
  })

  it('reads the modern error body shape', async () => {
    mockFetch.mockResolvedValueOnce(
      jsonResponse(400, {
        category: 'INVALID_QUERY_PARAMETER',
        message: 'Unknown model',
        details: 'aura-x is not a model',
        request_id: 'req-9',
      }),
    )

    const error = await apiErrorOf(createProvider().synthesize({ input: 'Hi', voice: 'aura-x' }))

    expect(error.code).toBe('INVALID_QUERY_PARAMETER')
    expect(error.message).toBe('Deepgram API error 400 (INVALID_QUERY_PARAMETER): Unknown model')
    expect(error.requestId).toBe('req-9')
  })

  it('quotes a non-JSON error body and tracks it without a detail', async () => {
    mockFetch.mockResolvedValueOnce(new Response('Internal Server Error', { status: 500 }))

    const error = await apiErrorOf(createProvider({ maxRetries: 0 }).listVoices())

    expect(error.status).toBe(500)
    expect(error.code).toBeUndefined()
    expect(error.body).toBeUndefined()
    expect(error.message).toBe('Deepgram API error 500: Internal Server Error')
    expect(trackBondFailure).toHaveBeenCalledExactlyOnceWith({
      bond: 'ai-speech-deepgram',
      operation: 'listVoices',
      error: { name: 'DeepgramHttp500' },
    })
  })

  it('points at the missing /v1 on a 404 from a versionless base URL', async () => {
    mockFetch.mockResolvedValueOnce(new Response('', { status: 404 }))

    const error = await apiErrorOf(
      createProvider({ baseUrl: 'https://api.deepgram.com' }).listVoices(),
    )

    expect(requestAt().url.href).toBe('https://api.deepgram.com/models')
    expect(error.message).toContain('no response body')
    expect(error.message).toContain('has no version path')
  })

  it('does not add the version hint when the base URL has one', async () => {
    mockFetch.mockResolvedValueOnce(new Response('', { status: 404 }))

    const error = await apiErrorOf(createProvider().listVoices())

    expect(error.message).toBe('Deepgram API error 404: no response body')
  })

  it('wraps a network failure as status 0 with the low-level code', async () => {
    const cause = Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' })
    mockFetch.mockRejectedValueOnce(new TypeError('fetch failed', { cause }))

    const error = await apiErrorOf(createProvider().transcribe({ audio: sampleAudio }))

    expect(error.status).toBe(0)
    expect(error.code).toBe('ECONNREFUSED')
    expect(error.cause).toBeInstanceOf(TypeError)
    expect(error.message).toBe(
      'Deepgram request to api.deepgram.com failed before a response (ECONNREFUSED)',
    )
    expect(trackBondFailure).toHaveBeenCalledExactlyOnceWith({
      bond: 'ai-speech-deepgram',
      operation: 'transcribe',
      error: { name: 'DeepgramNetworkError' },
      detail: 'ECONNREFUSED',
    })
  })

  it('reports a network failure without a code by its message', async () => {
    mockFetch.mockRejectedValueOnce(new Error('socket hang up'))

    const error = await apiErrorOf(createProvider().synthesize({ input: 'Hi' }))

    expect(error.code).toBeUndefined()
    expect(error.message).toContain('(socket hang up)')
    expect(trackBondFailure).toHaveBeenCalledExactlyOnceWith({
      bond: 'ai-speech-deepgram',
      operation: 'synthesize',
      error: { name: 'DeepgramNetworkError' },
    })
  })

  it('retries a 429 after Retry-After seconds, then succeeds untracked', async () => {
    vi.useFakeTimers()
    mockFetch
      .mockResolvedValueOnce(
        new Response('slow down', { status: 429, headers: { 'Retry-After': '2' } }),
      )
      .mockResolvedValueOnce(audioResponse([7]))

    const pending = createProvider().synthesize({ input: 'Hi' })
    await vi.advanceTimersByTimeAsync(1999)
    expect(mockFetch).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    const result = await pending

    expect(mockFetch).toHaveBeenCalledTimes(2)
    expect([...result.audio]).toEqual([7])
    expect(trackBondFailure).not.toHaveBeenCalled()
  })

  it('backs off exponentially and throws the last 503 once retries run out', async () => {
    vi.useFakeTimers()
    mockFetch
      .mockResolvedValueOnce(new Response('', { status: 503 }))
      .mockResolvedValueOnce(new Response('', { status: 503 }))
      .mockResolvedValueOnce(jsonResponse(503, { err_code: 'UNAVAILABLE', err_msg: 'busy' }))

    const pending = apiErrorOf(createProvider().transcribe({ audio: sampleAudio }))
    await vi.advanceTimersByTimeAsync(999)
    expect(mockFetch).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(mockFetch).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(2000)
    const error = await pending

    expect(mockFetch).toHaveBeenCalledTimes(3)
    expect(error.status).toBe(503)
    expect(error.code).toBe('UNAVAILABLE')
    expect(trackBondFailure).toHaveBeenCalledExactlyOnceWith({
      bond: 'ai-speech-deepgram',
      operation: 'transcribe',
      error: { name: 'DeepgramHttp503' },
      detail: 'UNAVAILABLE',
    })
  })

  it('does not retry with maxRetries: 0', async () => {
    mockFetch.mockResolvedValueOnce(new Response('', { status: 429 }))

    const error = await apiErrorOf(createProvider({ maxRetries: 0 }).synthesize({ input: 'Hi' }))

    expect(error.status).toBe(429)
    expect(mockFetch).toHaveBeenCalledTimes(1)
  })

  it('does not retry a 400', async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse(400, { err_code: 'Bad Request', err_msg: 'bad' }))

    await apiErrorOf(createProvider().transcribe({ audio: sampleAudio }))

    expect(mockFetch).toHaveBeenCalledTimes(1)
  })
})
