/**
 * Tests for the AssemblyAI speech provider: request shapes, result mapping,
 * configuration, error telemetry. `fetch` is mocked; no network calls.
 *
 * @module
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { trackBondFailure } from '@molecule/api-analytics'

import { ASSEMBLYAI_DEFAULT_BASE_URL } from '../constants.js'
import { AssemblyAIApiError } from '../errors.js'
import { createProvider, provider } from '../provider.js'
import {
  completedTranscript,
  DIARIZED_UTTERANCES,
  DIARIZED_WORDS,
  json,
  mockFetch,
  queueJob,
  SAMPLE_AUDIO,
  sent,
  sentJson,
  text,
  TRANSCRIPT_ID,
  UPLOAD_URL,
} from './helpers.js'

vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackBondFailure: vi.fn(),
}))

const BASE = ASSEMBLYAI_DEFAULT_BASE_URL

/**
 * Awaits a promise expected to reject with an `AssemblyAIApiError`.
 *
 * @param promise - The call under test.
 * @returns The error.
 */
async function apiError(promise: Promise<unknown>): Promise<AssemblyAIApiError> {
  const error = await promise.then(
    () => undefined,
    (reason: unknown) => reason,
  )
  if (!(error instanceof AssemblyAIApiError)) {
    throw new Error(`expected an AssemblyAIApiError, got ${String(error)}`)
  }
  return error
}

describe('AssemblyAI speech provider', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    vi.stubGlobal('fetch', mockFetch)
    vi.stubEnv('ASSEMBLYAI_API_KEY', 'env-key')
    vi.stubEnv('ASSEMBLYAI_BASE_URL', '')
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
  })

  // ===========================================================================
  // Shape
  // ===========================================================================

  describe('exported provider', () => {
    it('implements transcribe, translate and diarize — and no TTS or streaming', () => {
      expect(provider.name).toBe('assemblyai')
      expect(typeof provider.transcribe).toBe('function')
      expect(typeof provider.translate).toBe('function')
      expect(typeof provider.diarize).toBe('function')
      expect(provider.synthesize).toBeUndefined()
      expect(provider.synthesizeSpeech).toBeUndefined()
      expect(provider.synthesizeStream).toBeUndefined()
      expect(provider.listVoices).toBeUndefined()
      expect(provider.transcribeStream).toBeUndefined()
    })

    it('reads the environment at call time, not import time', async () => {
      vi.stubEnv('ASSEMBLYAI_API_KEY', 'late-key')
      vi.stubEnv('ASSEMBLYAI_BASE_URL', 'https://late.example/v2')
      // Completed on create: the default provider's 3 s poll wait never starts.
      mockFetch
        .mockResolvedValueOnce(json(200, { upload_url: UPLOAD_URL }))
        .mockResolvedValueOnce(json(200, completedTranscript()))

      await provider.transcribe({ audio: SAMPLE_AUDIO })

      expect(sent(0).url).toBe('https://late.example/v2/upload')
      expect(sent(0).headers.get('authorization')).toBe('late-key')
      expect(sent(1).headers.get('authorization')).toBe('late-key')
    })

    it('works with destructured methods (no `this` binding)', async () => {
      const { transcribe } = createProvider({ pollIntervalMs: 0 })
      queueJob()

      await expect(transcribe({ audio: SAMPLE_AUDIO })).resolves.toMatchObject({
        text: expect.any(String),
      })
    })
  })

  // ===========================================================================
  // transcribe()
  // ===========================================================================

  describe('transcribe()', () => {
    it('uploads, creates a transcript with language detection, polls, and maps the result', async () => {
      queueJob()
      const speech = createProvider({ pollIntervalMs: 0 })

      const result = await speech.transcribe({ audio: SAMPLE_AUDIO })

      expect(result).toEqual({
        text: 'Good morning everyone. Thanks for joining.',
        language: 'en',
        duration: 3.2,
      })
      expect(mockFetch).toHaveBeenCalledTimes(3)

      const upload = sent(0)
      expect(upload.url).toBe(`${BASE}/upload`)
      expect(upload.method).toBe('POST')
      expect(upload.headers.get('authorization')).toBe('env-key')
      expect(upload.headers.get('content-type')).toBe('application/octet-stream')
      expect(upload.init.redirect).toBe('error')
      expect(upload.init.signal).toBeInstanceOf(AbortSignal)
      expect(upload.init.body).toBeInstanceOf(Uint8Array)
      expect(Array.from(upload.init.body as Uint8Array)).toEqual(Array.from(SAMPLE_AUDIO))

      const create = sent(1)
      expect(create.url).toBe(`${BASE}/transcript`)
      expect(create.method).toBe('POST')
      expect(create.headers.get('authorization')).toBe('env-key')
      expect(create.headers.get('content-type')).toBe('application/json')
      expect(sentJson(1)).toEqual({ audio_url: UPLOAD_URL, language_detection: true })

      const poll = sent(2)
      expect(poll.url).toBe(`${BASE}/transcript/${TRANSCRIPT_ID}`)
      expect(poll.method).toBe('GET')
      expect(poll.headers.get('authorization')).toBe('env-key')
      expect(poll.init.body).toBeUndefined()
    })

    it('uploads Buffer audio byte-for-byte, including a pooled Buffer slice', async () => {
      queueJob()
      const audio = Buffer.from('pooled-audio-bytes')

      await createProvider({ pollIntervalMs: 0 }).transcribe({ audio })

      expect(Buffer.from(sent(0).init.body as Uint8Array).toString()).toBe('pooled-audio-bytes')
    })

    it('polls through queued and processing until completed', async () => {
      mockFetch
        .mockResolvedValueOnce(json(200, { upload_url: UPLOAD_URL }))
        .mockResolvedValueOnce(json(200, { id: TRANSCRIPT_ID, status: 'queued' }))
        .mockResolvedValueOnce(json(200, { id: TRANSCRIPT_ID, status: 'queued' }))
        .mockResolvedValueOnce(json(200, { id: TRANSCRIPT_ID, status: 'processing' }))
        .mockResolvedValueOnce(json(200, completedTranscript()))

      const result = await createProvider({ pollIntervalMs: 0 }).transcribe({ audio: SAMPLE_AUDIO })

      expect(result.text).toBe('Good morning everyone. Thanks for joining.')
      expect(mockFetch).toHaveBeenCalledTimes(5)
    })

    it('waits pollIntervalMs between polls', async () => {
      vi.useFakeTimers()
      mockFetch
        .mockResolvedValueOnce(json(200, { upload_url: UPLOAD_URL }))
        .mockResolvedValueOnce(json(200, { id: TRANSCRIPT_ID, status: 'processing' }))
        .mockResolvedValueOnce(json(200, completedTranscript()))

      const pending = createProvider({ pollIntervalMs: 2_000 }).transcribe({ audio: SAMPLE_AUDIO })
      await vi.advanceTimersByTimeAsync(1_999)
      expect(mockFetch).toHaveBeenCalledTimes(2)
      await vi.advanceTimersByTimeAsync(1)
      await expect(pending).resolves.toMatchObject({ language: 'en' })
      expect(mockFetch).toHaveBeenCalledTimes(3)
    })

    it('returns a completed-on-create transcript without polling', async () => {
      mockFetch
        .mockResolvedValueOnce(json(200, { upload_url: UPLOAD_URL }))
        .mockResolvedValueOnce(json(200, completedTranscript()))

      await createProvider({ pollIntervalMs: 0 }).transcribe({ audio: SAMPLE_AUDIO })

      expect(mockFetch).toHaveBeenCalledTimes(2)
    })

    it('sends model, language, prompt and temperature', async () => {
      queueJob()

      await createProvider({ pollIntervalMs: 0, defaultSTTModel: 'universal-2' }).transcribe({
        audio: SAMPLE_AUDIO,
        model: 'assemblyai-stt-3-7',
        language: 'en-US',
        prompt: 'A product standup about the Q3 roadmap.',
        temperature: 0.2,
      })

      expect(sentJson(1)).toEqual({
        audio_url: UPLOAD_URL,
        speech_models: ['assemblyai-stt-3-7'],
        language_code: 'en_us',
        prompt: 'A product standup about the Q3 roadmap.',
        temperature: 0.2,
      })
    })

    it('falls back to config.defaultSTTModel and detects language for a blank language', async () => {
      queueJob()

      await createProvider({ pollIntervalMs: 0, defaultSTTModel: 'universal-2' }).transcribe({
        audio: SAMPLE_AUDIO,
        language: '  ',
      })

      expect(sentJson(1)).toEqual({
        audio_url: UPLOAD_URL,
        speech_models: ['universal-2'],
        language_detection: true,
      })
    })

    it('diarizes: speaker_labels + max speakers, segments from utterances, labelled by first speaker', async () => {
      queueJob(completedTranscript({ words: DIARIZED_WORDS, utterances: DIARIZED_UTTERANCES }))

      const result = await createProvider({ pollIntervalMs: 0 }).transcribe({
        audio: SAMPLE_AUDIO,
        diarize: true,
        maxSpeakers: 2,
      })

      expect(sentJson(1)).toEqual({
        audio_url: UPLOAD_URL,
        language_detection: true,
        speaker_labels: true,
        speaker_options: { max_speakers_expected: 2 },
      })
      expect(result.segments).toEqual([
        { id: 0, start: 0, end: 1.2, text: 'Good morning everyone.', speaker: 'speaker_0' },
        { id: 1, start: 1.5, end: 2.8, text: 'Thanks for joining.', speaker: 'speaker_1' },
        { id: 2, start: 3, end: 3.2, text: 'Let us begin.', speaker: 'speaker_0' },
      ])
      expect(result.words).toEqual([
        { word: 'Good', start: 0, end: 0.3, speaker: 'speaker_0' },
        { word: 'morning', start: 0.3, end: 0.7, speaker: 'speaker_0' },
        { word: 'Thanks', start: 1.5, end: 1.9, speaker: 'speaker_1' },
      ])
    })

    it('omits speaker_options when diarizing without maxSpeakers', async () => {
      queueJob(completedTranscript({ utterances: [] }))

      const result = await createProvider({ pollIntervalMs: 0 }).transcribe({
        audio: SAMPLE_AUDIO,
        diarize: true,
      })

      expect(sentJson(1)).toEqual({
        audio_url: UPLOAD_URL,
        language_detection: true,
        speaker_labels: true,
      })
      expect(result.segments).toEqual([])
    })

    it('ignores maxSpeakers without diarize', async () => {
      queueJob()

      await createProvider({ pollIntervalMs: 0 }).transcribe({
        audio: SAMPLE_AUDIO,
        maxSpeakers: 0,
      })

      expect(sentJson(1)).toEqual({ audio_url: UPLOAD_URL, language_detection: true })
    })

    it.each([0, -1, 1.5, Number.NaN])(
      'rejects maxSpeakers %s before any request',
      async (maxSpeakers) => {
        await expect(
          createProvider().transcribe({ audio: SAMPLE_AUDIO, diarize: true, maxSpeakers }),
        ).rejects.toThrow(RangeError)
        expect(mockFetch).not.toHaveBeenCalled()
        expect(trackBondFailure).not.toHaveBeenCalled()
      },
    )

    it("returns words (no speakers) for timestampGranularity 'word'", async () => {
      queueJob()

      const result = await createProvider({ pollIntervalMs: 0 }).transcribe({
        audio: SAMPLE_AUDIO,
        timestampGranularity: 'word',
      })

      expect(result.words).toEqual([
        { word: 'Good', start: 0, end: 0.3 },
        { word: 'morning', start: 0.3, end: 0.7 },
        { word: 'Thanks', start: 1.5, end: 1.9 },
      ])
      expect(result.segments).toBeUndefined()
      expect(mockFetch).toHaveBeenCalledTimes(3)
    })

    it("fetches sentences as segments for timestampGranularity 'both'", async () => {
      queueJob()
      mockFetch.mockResolvedValueOnce(
        json(200, {
          id: TRANSCRIPT_ID,
          sentences: [
            { text: 'Good morning everyone.', start: 0, end: 1200, speaker: null, words: [] },
            { text: 'Thanks for joining.', start: 1500, end: 2800, speaker: null, words: [] },
          ],
        }),
      )

      const result = await createProvider({ pollIntervalMs: 0 }).transcribe({
        audio: SAMPLE_AUDIO,
        timestampGranularity: 'both',
      })

      expect(sent(3).url).toBe(`${BASE}/transcript/${TRANSCRIPT_ID}/sentences`)
      expect(sent(3).method).toBe('GET')
      expect(result.segments).toEqual([
        { id: 0, start: 0, end: 1.2, text: 'Good morning everyone.' },
        { id: 1, start: 1.5, end: 2.8, text: 'Thanks for joining.' },
      ])
      expect(result.words).toHaveLength(3)
    })

    it("fetches sentences for 'segment' but returns no words", async () => {
      queueJob()
      mockFetch.mockResolvedValueOnce(json(200, { sentences: [] }))

      const result = await createProvider({ pollIntervalMs: 0 }).transcribe({
        audio: SAMPLE_AUDIO,
        timestampGranularity: 'segment',
      })

      expect(result.segments).toEqual([])
      expect(result.words).toBeUndefined()
    })

    it("returns only the text for responseFormat 'text'", async () => {
      queueJob()

      const result = await createProvider({ pollIntervalMs: 0 }).transcribe({
        audio: SAMPLE_AUDIO,
        responseFormat: 'text',
        diarize: true,
      })

      expect(result).toEqual({ text: 'Good morning everyone. Thanks for joining.' })
    })

    it.each(['srt', 'vtt'] as const)(
      "exports subtitles for responseFormat '%s'",
      async (format) => {
        queueJob()
        mockFetch.mockResolvedValueOnce(
          text(200, '1\n00:00:00,000 --> 00:00:01,200\nGood morning everyone.\n'),
        )

        const result = await createProvider({ pollIntervalMs: 0 }).transcribe({
          audio: SAMPLE_AUDIO,
          responseFormat: format,
        })

        expect(sent(3).url).toBe(`${BASE}/transcript/${TRANSCRIPT_ID}/${format}`)
        expect(sent(3).method).toBe('GET')
        expect(result).toEqual({
          text: '1\n00:00:00,000 --> 00:00:01,200\nGood morning everyone.\n',
        })
      },
    )

    it('maps a no-speech transcript (null text, no words) to empty text', async () => {
      queueJob(
        completedTranscript({ text: null, words: [], language_code: null, audio_duration: null }),
      )

      const result = await createProvider({ pollIntervalMs: 0 }).transcribe({ audio: SAMPLE_AUDIO })

      expect(result).toEqual({ text: '' })
    })

    it('returns empty text for empty audio without calling AssemblyAI', async () => {
      await expect(createProvider().transcribe({ audio: new Uint8Array(0) })).resolves.toEqual({
        text: '',
      })
      expect(mockFetch).not.toHaveBeenCalled()
    })
  })

  // ===========================================================================
  // translate()
  // ===========================================================================

  describe('translate()', () => {
    it('requests an English translation and returns it with the detected language', async () => {
      queueJob(
        completedTranscript({
          text: 'Bonjour à tous.',
          language_code: 'fr',
          translated_texts: { en: 'Hello everyone.' },
        }),
      )

      const result = await createProvider({ pollIntervalMs: 0 }).translate({
        audio: SAMPLE_AUDIO,
        model: 'assemblyai-stt-3-7',
        prompt: 'A greeting.',
        temperature: 0,
      })

      expect(sentJson(1)).toEqual({
        audio_url: UPLOAD_URL,
        speech_models: ['assemblyai-stt-3-7'],
        language_detection: true,
        prompt: 'A greeting.',
        temperature: 0,
        speech_understanding: { request: { translation: { target_languages: ['en'] } } },
      })
      expect(result).toEqual({ text: 'Hello everyone.', language: 'fr', duration: 3.2 })
    })

    it('returns the transcript itself for English audio (AssemblyAI skips same-language translation)', async () => {
      queueJob(completedTranscript({ translated_texts: {} }))

      const result = await createProvider({ pollIntervalMs: 0 }).translate({ audio: SAMPLE_AUDIO })

      expect(result.text).toBe('Good morning everyone. Thanks for joining.')
      expect(result.language).toBe('en')
    })

    it('returns empty text for audio with no speech', async () => {
      queueJob(completedTranscript({ text: '', language_code: 'de', translated_texts: {} }))

      await expect(
        createProvider({ pollIntervalMs: 0 }).translate({ audio: SAMPLE_AUDIO }),
      ).resolves.toEqual({
        text: '',
        language: 'de',
        duration: 3.2,
      })
    })

    it("returns only the text for responseFormat 'text'", async () => {
      queueJob(completedTranscript({ language_code: 'es', translated_texts: { en: 'Hi.' } }))

      await expect(
        createProvider({ pollIntervalMs: 0 }).translate({
          audio: SAMPLE_AUDIO,
          responseFormat: 'text',
        }),
      ).resolves.toEqual({ text: 'Hi.' })
    })

    it('throws TRANSLATION_FAILED when non-English audio comes back untranslated', async () => {
      queueJob(completedTranscript({ text: 'Hola.', language_code: 'es', translated_texts: {} }))

      const error = await apiError(
        createProvider({ pollIntervalMs: 0 }).translate({ audio: SAMPLE_AUDIO }),
      )

      expect(error.code).toBe('TRANSLATION_FAILED')
      expect(error.status).toBe(200)
      expect(error.transcriptId).toBe(TRANSCRIPT_ID)
      expect(trackBondFailure).toHaveBeenCalledExactlyOnceWith({
        bond: 'ai-speech-assemblyai',
        operation: 'translate',
        error: { name: 'AssemblyAITranslationFailed' },
      })
    })

    it.each(['srt', 'vtt'] as const)(
      "rejects responseFormat '%s' before any request",
      async (format) => {
        await expect(
          createProvider().translate({ audio: SAMPLE_AUDIO, responseFormat: format }),
        ).rejects.toThrow(TypeError)
        expect(mockFetch).not.toHaveBeenCalled()
      },
    )

    it('returns empty text for empty audio without calling AssemblyAI', async () => {
      await expect(createProvider().translate({ audio: Buffer.alloc(0) })).resolves.toEqual({
        text: '',
      })
      expect(mockFetch).not.toHaveBeenCalled()
    })
  })

  // ===========================================================================
  // diarize()
  // ===========================================================================

  describe('diarize()', () => {
    it('returns speaker turns without text, labelled by who spoke first', async () => {
      queueJob(completedTranscript({ words: DIARIZED_WORDS, utterances: DIARIZED_UTTERANCES }))

      const result = await createProvider({
        pollIntervalMs: 0,
        defaultSTTModel: 'universal-2',
      }).diarize({
        audio: SAMPLE_AUDIO,
        maxSpeakers: 4,
      })

      expect(sentJson(1)).toEqual({
        audio_url: UPLOAD_URL,
        speech_models: ['universal-2'],
        language_detection: true,
        speaker_labels: true,
        speaker_options: { max_speakers_expected: 4 },
      })
      expect(result).toEqual({
        segments: [
          { start: 0, end: 1.2, speaker: 'speaker_0' },
          { start: 1.5, end: 2.8, speaker: 'speaker_1' },
          { start: 3, end: 3.2, speaker: 'speaker_0' },
        ],
      })
    })

    it('returns no segments for a transcript without utterances', async () => {
      queueJob(completedTranscript({ utterances: null }))

      await expect(
        createProvider({ pollIntervalMs: 0 }).diarize({ audio: SAMPLE_AUDIO }),
      ).resolves.toEqual({
        segments: [],
      })
      expect(sentJson(1)).toEqual({
        audio_url: UPLOAD_URL,
        language_detection: true,
        speaker_labels: true,
      })
    })

    it('throws INVALID_RESPONSE for an utterance without a speaker label', async () => {
      queueJob(
        completedTranscript({ utterances: [{ text: 'Hi.', start: 0, end: 500, speaker: null }] }),
      )

      const error = await apiError(
        createProvider({ pollIntervalMs: 0 }).diarize({ audio: SAMPLE_AUDIO }),
      )

      expect(error.code).toBe('INVALID_RESPONSE')
      expect(error.transcriptId).toBe(TRANSCRIPT_ID)
      expect(trackBondFailure).toHaveBeenCalledExactlyOnceWith({
        bond: 'ai-speech-assemblyai',
        operation: 'diarize',
        error: { name: 'AssemblyAIInvalidResponse' },
      })
    })

    it('rejects an invalid maxSpeakers before any request', async () => {
      await expect(
        createProvider().diarize({ audio: SAMPLE_AUDIO, maxSpeakers: 0 }),
      ).rejects.toThrow('maxSpeakers must be a positive integer')
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('returns no segments for empty audio without calling AssemblyAI', async () => {
      await expect(createProvider().diarize({ audio: new Uint8Array(0) })).resolves.toEqual({
        segments: [],
      })
      expect(mockFetch).not.toHaveBeenCalled()
    })
  })

  // ===========================================================================
  // Configuration
  // ===========================================================================

  describe('configuration', () => {
    it('throws config.notConfigured (503) when ASSEMBLYAI_API_KEY is missing — before any request', async () => {
      vi.stubEnv('ASSEMBLYAI_API_KEY', '')

      for (const call of [
        () => provider.transcribe({ audio: SAMPLE_AUDIO }),
        () => provider.translate({ audio: SAMPLE_AUDIO }),
        () => provider.diarize({ audio: SAMPLE_AUDIO }),
        () => provider.transcribe({ audio: new Uint8Array(0) }),
      ]) {
        const error = await call().then(
          () => undefined,
          (reason: unknown) => reason,
        )
        expect(error).toBeInstanceOf(Error)
        expect(error).toMatchObject({ statusCode: 503, errorKey: 'config.notConfigured' })
        expect((error as Error).message).toContain('ASSEMBLYAI_API_KEY')
      }
      expect(mockFetch).not.toHaveBeenCalled()
      expect(trackBondFailure).not.toHaveBeenCalled()
    })

    it('prefers config.apiKey over the environment', async () => {
      queueJob()

      await createProvider({ apiKey: 'config-key', pollIntervalMs: 0 }).transcribe({
        audio: SAMPLE_AUDIO,
      })

      for (const index of [0, 1, 2])
        expect(sent(index).headers.get('authorization')).toBe('config-key')
    })

    it('honors ASSEMBLYAI_BASE_URL (trailing slash trimmed) on every request', async () => {
      vi.stubEnv('ASSEMBLYAI_BASE_URL', 'https://api.eu.assemblyai.com/v2/')
      queueJob()

      await createProvider({ pollIntervalMs: 0 }).transcribe({ audio: SAMPLE_AUDIO })

      expect(sent(0).url).toBe('https://api.eu.assemblyai.com/v2/upload')
      expect(sent(1).url).toBe('https://api.eu.assemblyai.com/v2/transcript')
      expect(sent(2).url).toBe(`https://api.eu.assemblyai.com/v2/transcript/${TRANSCRIPT_ID}`)
    })

    it('prefers config.baseUrl over ASSEMBLYAI_BASE_URL', async () => {
      vi.stubEnv('ASSEMBLYAI_BASE_URL', 'https://env.example/v2')
      queueJob()

      await createProvider({ baseUrl: 'http://localhost:8080/v2', pollIntervalMs: 0 }).transcribe({
        audio: SAMPLE_AUDIO,
      })

      expect(sent(0).url).toBe('http://localhost:8080/v2/upload')
    })

    it.each(['not a url', 'ftp://api.assemblyai.com/v2'])(
      'rejects base URL %j with a TypeError before any request',
      async (baseUrl) => {
        vi.stubEnv('ASSEMBLYAI_BASE_URL', baseUrl)

        await expect(provider.transcribe({ audio: SAMPLE_AUDIO })).rejects.toThrow(TypeError)
        expect(mockFetch).not.toHaveBeenCalled()
        expect(trackBondFailure).not.toHaveBeenCalled()
      },
    )

    it.each([
      [{ pollIntervalMs: -1 }, 'pollIntervalMs'],
      [{ timeoutMs: Number.POSITIVE_INFINITY }, 'timeoutMs'],
      [{ maxRetries: 1.5 }, 'maxRetries'],
      [{ maxRetries: -1 }, 'maxRetries'],
    ])('rejects config %j', (config, field) => {
      expect(() => createProvider(config)).toThrow(new RegExp(`config\\.${field}`))
    })
  })

  // ===========================================================================
  // Errors & telemetry
  // ===========================================================================

  describe('errors and telemetry', () => {
    it('throws AssemblyAIApiError for a 401 and reports it once', async () => {
      mockFetch.mockResolvedValueOnce(
        json(401, { error: 'Authentication error, API token missing/invalid', status: 'error' }),
      )

      const error = await apiError(provider.transcribe({ audio: SAMPLE_AUDIO }))

      expect(error.name).toBe('AssemblyAIApiError')
      expect(error.status).toBe(401)
      expect(error.code).toBeUndefined()
      expect(error.body).toEqual({
        error: 'Authentication error, API token missing/invalid',
        status: 'error',
      })
      expect(error.message).toBe(
        'AssemblyAI API error 401 on POST /upload: Authentication error, API token missing/invalid — check the AssemblyAI API key (ASSEMBLYAI_API_KEY)',
      )
      // Not tagged: API middleware must answer 500, not echo AssemblyAI's status.
      expect(error).not.toHaveProperty('statusCode')
      expect(error).not.toHaveProperty('errorKey')
      expect(mockFetch).toHaveBeenCalledTimes(1)
      expect(trackBondFailure).toHaveBeenCalledExactlyOnceWith({
        bond: 'ai-speech-assemblyai',
        operation: 'transcribe',
        error: { name: 'AssemblyAIHttp401' },
      })
    })

    it('quotes a non-JSON 5xx body and does not retry a 500', async () => {
      mockFetch
        .mockResolvedValueOnce(json(200, { upload_url: UPLOAD_URL }))
        .mockResolvedValueOnce(text(500, 'upstream exploded'))

      const error = await apiError(
        createProvider({ pollIntervalMs: 0 }).transcribe({ audio: SAMPLE_AUDIO }),
      )

      expect(error.status).toBe(500)
      expect(error.body).toBeUndefined()
      expect(error.message).toBe('AssemblyAI API error 500 on POST /transcript: upstream exploded')
      expect(mockFetch).toHaveBeenCalledTimes(2)
      expect(trackBondFailure).toHaveBeenCalledExactlyOnceWith({
        bond: 'ai-speech-assemblyai',
        operation: 'transcribe',
        error: { name: 'AssemblyAIHttp500' },
      })
    })

    it('throws TRANSCRIPT_ERROR when the job ends in status error', async () => {
      queueJob({
        id: TRANSCRIPT_ID,
        status: 'error',
        error: 'Transcoding failed. File does not appear to contain audio.',
      })

      const error = await apiError(
        createProvider({ pollIntervalMs: 0 }).transcribe({ audio: SAMPLE_AUDIO }),
      )

      expect(error.code).toBe('TRANSCRIPT_ERROR')
      expect(error.status).toBe(200)
      expect(error.transcriptId).toBe(TRANSCRIPT_ID)
      expect(error.body).toEqual({
        status: 'error',
        error: 'Transcoding failed. File does not appear to contain audio.',
      })
      expect(error.message).toContain('Transcoding failed')
      expect(trackBondFailure).toHaveBeenCalledExactlyOnceWith({
        bond: 'ai-speech-assemblyai',
        operation: 'transcribe',
        error: { name: 'AssemblyAITranscriptError' },
      })
    })

    it('wraps a network failure (status 0, low-level code, cause kept) and reports it', async () => {
      const failure = new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } })
      mockFetch.mockRejectedValueOnce(failure)

      const error = await apiError(provider.diarize({ audio: SAMPLE_AUDIO }))

      expect(error.status).toBe(0)
      expect(error.code).toBe('ECONNREFUSED')
      expect(error.cause).toBe(failure)
      expect(error.message).toBe(
        'AssemblyAI request failed on POST /upload: fetch failed (ECONNREFUSED)',
      )
      expect(trackBondFailure).toHaveBeenCalledExactlyOnceWith({
        bond: 'ai-speech-assemblyai',
        operation: 'diarize',
        error: { name: 'AssemblyAINetworkError' },
        detail: 'ECONNREFUSED',
      })
    })

    it('uses NETWORK_ERROR when the failure has no low-level code', async () => {
      mockFetch.mockRejectedValueOnce(new Error('socket hang up'))

      const error = await apiError(provider.translate({ audio: SAMPLE_AUDIO }))

      expect(error.code).toBe('NETWORK_ERROR')
      expect(trackBondFailure).toHaveBeenCalledExactlyOnceWith({
        bond: 'ai-speech-assemblyai',
        operation: 'translate',
        error: { name: 'AssemblyAINetworkError' },
        detail: 'NETWORK_ERROR',
      })
    })

    it('throws TIMEOUT once the deadline passes while the job is still processing', async () => {
      mockFetch
        .mockResolvedValueOnce(json(200, { upload_url: UPLOAD_URL }))
        .mockResolvedValueOnce(json(200, { id: TRANSCRIPT_ID, status: 'processing' }))

      const error = await apiError(
        createProvider({ pollIntervalMs: 0, timeoutMs: 0 }).transcribe({ audio: SAMPLE_AUDIO }),
      )

      expect(error.code).toBe('TIMEOUT')
      expect(error.status).toBe(0)
      expect(error.transcriptId).toBe(TRANSCRIPT_ID)
      expect(error.message).toContain('config.timeoutMs')
      expect(trackBondFailure).toHaveBeenCalledExactlyOnceWith({
        bond: 'ai-speech-assemblyai',
        operation: 'transcribe',
        error: { name: 'AssemblyAITimeout' },
      })
    })

    it('maps a request aborted by the deadline to TIMEOUT, naming the transcript when polling', async () => {
      const abort = new DOMException('The operation was aborted due to timeout', 'TimeoutError')
      mockFetch
        .mockResolvedValueOnce(json(200, { upload_url: UPLOAD_URL }))
        .mockResolvedValueOnce(json(200, { id: TRANSCRIPT_ID, status: 'queued' }))
        .mockRejectedValueOnce(abort)

      const error = await apiError(
        createProvider({ pollIntervalMs: 0 }).transcribe({ audio: SAMPLE_AUDIO }),
      )

      expect(error.code).toBe('TIMEOUT')
      expect(error.transcriptId).toBe(TRANSCRIPT_ID)
      expect(error.cause).toBe(abort)
    })

    it('maps an upload aborted by the deadline to TIMEOUT', async () => {
      mockFetch.mockRejectedValueOnce(new DOMException('This operation was aborted', 'AbortError'))

      const error = await apiError(provider.transcribe({ audio: SAMPLE_AUDIO }))

      expect(error.code).toBe('TIMEOUT')
      expect(error.transcriptId).toBeUndefined()
    })

    it('throws INVALID_RESPONSE for a non-JSON 2xx body', async () => {
      mockFetch.mockResolvedValueOnce(text(200, '<html>gateway</html>'))

      const error = await apiError(provider.transcribe({ audio: SAMPLE_AUDIO }))

      expect(error.code).toBe('INVALID_RESPONSE')
      expect(error.status).toBe(200)
      expect(trackBondFailure).toHaveBeenCalledExactlyOnceWith({
        bond: 'ai-speech-assemblyai',
        operation: 'transcribe',
        error: { name: 'AssemblyAIInvalidResponse' },
      })
    })

    it('throws INVALID_RESPONSE when the upload response has no upload_url', async () => {
      mockFetch.mockResolvedValueOnce(json(200, { url: 'nope' }))

      const error = await apiError(provider.transcribe({ audio: SAMPLE_AUDIO }))

      expect(error.code).toBe('INVALID_RESPONSE')
      expect(error.message).toContain('no upload_url')
      expect(mockFetch).toHaveBeenCalledTimes(1)
    })

    it('throws INVALID_RESPONSE when the created transcript has no id', async () => {
      mockFetch
        .mockResolvedValueOnce(json(200, { upload_url: UPLOAD_URL }))
        .mockResolvedValueOnce(json(200, { status: 'queued' }))

      const error = await apiError(provider.transcribe({ audio: SAMPLE_AUDIO }))

      expect(error.code).toBe('INVALID_RESPONSE')
      expect(mockFetch).toHaveBeenCalledTimes(2)
    })
  })

  // ===========================================================================
  // Retries
  // ===========================================================================

  describe('retries', () => {
    it('retries a 429 after Retry-After, then succeeds', async () => {
      mockFetch.mockResolvedValueOnce(
        json(429, { error: 'Too many requests' }, { 'Retry-After': '0' }),
      )
      queueJob()

      const result = await createProvider({ pollIntervalMs: 0 }).transcribe({ audio: SAMPLE_AUDIO })

      expect(result.language).toBe('en')
      expect(mockFetch).toHaveBeenCalledTimes(4)
      expect(sent(0).url).toBe(`${BASE}/upload`)
      expect(sent(1).url).toBe(`${BASE}/upload`)
      expect(trackBondFailure).not.toHaveBeenCalled()
    })

    it('backs off exponentially when there is no Retry-After', async () => {
      vi.useFakeTimers()
      mockFetch
        .mockResolvedValueOnce(json(503, { error: 'Service unavailable' }))
        .mockResolvedValueOnce(json(503, { error: 'Service unavailable' }))
      queueJob()

      const pending = createProvider({ pollIntervalMs: 0 }).transcribe({ audio: SAMPLE_AUDIO })
      await vi.advanceTimersByTimeAsync(999)
      expect(mockFetch).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(1)
      expect(mockFetch).toHaveBeenCalledTimes(2)
      await vi.advanceTimersByTimeAsync(1_999)
      expect(mockFetch).toHaveBeenCalledTimes(2)
      await vi.advanceTimersByTimeAsync(1)
      expect(mockFetch).toHaveBeenCalledTimes(4)
      // The upload succeeded; the zero-length poll wait is a fake timer too.
      await vi.runAllTimersAsync()
      await expect(pending).resolves.toMatchObject({ language: 'en' })
      expect(mockFetch).toHaveBeenCalledTimes(5)
    })

    it('retries a 502 on a poll (GET) but not on a POST', async () => {
      mockFetch
        .mockResolvedValueOnce(json(200, { upload_url: UPLOAD_URL }))
        .mockResolvedValueOnce(json(200, { id: TRANSCRIPT_ID, status: 'queued' }))
        .mockResolvedValueOnce(text(502, 'Bad Gateway', { 'Retry-After': '0' }))
        .mockResolvedValueOnce(json(200, completedTranscript()))

      await expect(
        createProvider({ pollIntervalMs: 0 }).transcribe({ audio: SAMPLE_AUDIO }),
      ).resolves.toMatchObject({ language: 'en' })
      expect(mockFetch).toHaveBeenCalledTimes(4)

      mockFetch.mockReset()
      mockFetch.mockResolvedValueOnce(text(502, 'Bad Gateway', { 'Retry-After': '0' }))
      const error = await apiError(
        createProvider({ pollIntervalMs: 0 }).transcribe({ audio: SAMPLE_AUDIO }),
      )
      expect(error.status).toBe(502)
      expect(mockFetch).toHaveBeenCalledTimes(1)
    })

    it('gives up after maxRetries and reports the last status', async () => {
      mockFetch
        .mockResolvedValueOnce(json(503, { error: 'busy' }, { 'Retry-After': '0' }))
        .mockResolvedValueOnce(json(503, { error: 'busy' }, { 'Retry-After': '0' }))

      const error = await apiError(
        createProvider({ maxRetries: 1 }).transcribe({ audio: SAMPLE_AUDIO }),
      )

      expect(error.status).toBe(503)
      expect(error.message).toBe('AssemblyAI API error 503 on POST /upload: busy')
      expect(mockFetch).toHaveBeenCalledTimes(2)
      expect(trackBondFailure).toHaveBeenCalledExactlyOnceWith({
        bond: 'ai-speech-assemblyai',
        operation: 'transcribe',
        error: { name: 'AssemblyAIHttp503' },
      })
    })

    it('does not retry when the wait would pass the deadline', async () => {
      mockFetch.mockResolvedValueOnce(json(429, { error: 'slow down' }, { 'Retry-After': '30' }))

      const error = await apiError(
        createProvider({ timeoutMs: 5_000 }).transcribe({ audio: SAMPLE_AUDIO }),
      )

      expect(error.status).toBe(429)
      expect(error.message).toContain('rate limited by AssemblyAI')
      expect(mockFetch).toHaveBeenCalledTimes(1)
    })
  })
})
