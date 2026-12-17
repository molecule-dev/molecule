/**
 * Unit tests for AssemblyAI transcript parsing and normalization.
 *
 * @module
 */

import { describe, expect, it } from 'vitest'

import { AssemblyAIApiError } from '../errors.js'
import {
  createSpeakerLabeler,
  parseSentences,
  parseSpans,
  parseTranscript,
  parseUploadUrl,
  toAssemblyAILanguage,
  toIsoLanguage,
  toSegments,
  toWords,
} from '../transcript.js'

describe('AssemblyAI transcript helpers', () => {
  describe('parseSpans()', () => {
    it('keeps well-formed spans and drops entries without text or times', () => {
      expect(
        parseSpans([
          { text: 'ok', start: 0, end: 100, speaker: 'A' },
          { text: 'no-speaker', start: 100, end: 200, speaker: null },
          { text: 'blank-speaker', start: 200, end: 300, speaker: '' },
          { start: 0, end: 1 },
          { text: 'no-times' },
          { text: 'nan', start: Number.NaN, end: 1 },
          null,
          'word',
        ]),
      ).toEqual([
        { text: 'ok', start: 0, end: 100, speaker: 'A' },
        { text: 'no-speaker', start: 100, end: 200, speaker: undefined },
        { text: 'blank-speaker', start: 200, end: 300, speaker: undefined },
      ])
    })

    it('returns [] for a missing or non-array field', () => {
      expect(parseSpans(undefined)).toEqual([])
      expect(parseSpans(null)).toEqual([])
      expect(parseSpans({ text: 'x' })).toEqual([])
    })
  })

  describe('parseTranscript()', () => {
    it('reads the fields the bond uses and keeps only string translations', () => {
      expect(
        parseTranscript(
          {
            id: 't1',
            status: 'completed',
            text: 'Hola',
            language_code: 'es',
            audio_duration: 1.5,
            translated_texts: { en: 'Hello', de: 42 },
          },
          200,
          'GET /transcript/{id}',
        ),
      ).toEqual({
        id: 't1',
        status: 'completed',
        text: 'Hola',
        words: [],
        utterances: [],
        languageCode: 'es',
        audioDuration: 1.5,
        error: undefined,
        translatedTexts: { en: 'Hello' },
      })
    })

    it('throws INVALID_RESPONSE for a non-object or a transcript without id/status', () => {
      for (const body of [
        null,
        'text',
        [],
        { id: 't1' },
        { status: 'queued' },
        { id: '', status: 'queued' },
      ]) {
        let caught: unknown
        try {
          parseTranscript(body, 200, 'POST /transcript')
        } catch (error) {
          caught = error
        }
        expect(caught).toBeInstanceOf(AssemblyAIApiError)
        expect(caught).toMatchObject({ code: 'INVALID_RESPONSE', status: 200 })
      }
    })
  })

  describe('parseUploadUrl() / parseSentences()', () => {
    it('reads upload_url', () => {
      expect(parseUploadUrl({ upload_url: 'https://cdn.assemblyai.com/upload/x' }, 200)).toBe(
        'https://cdn.assemblyai.com/upload/x',
      )
      expect(() => parseUploadUrl({}, 200)).toThrow(AssemblyAIApiError)
    })

    it('reads sentences and rejects a body without them', () => {
      expect(
        parseSentences({ sentences: [{ text: 'Hi.', start: 0, end: 400 }] }, 200, 't1'),
      ).toEqual([{ text: 'Hi.', start: 0, end: 400, speaker: undefined }])
      expect(() => parseSentences({ id: 't1' }, 200, 't1')).toThrow(/no sentences array/)
    })
  })

  describe('language codes', () => {
    it('converts a caller code to AssemblyAI form', () => {
      expect(toAssemblyAILanguage('en-US')).toBe('en_us')
      expect(toAssemblyAILanguage(' FR ')).toBe('fr')
      expect(toAssemblyAILanguage('en_au')).toBe('en_au')
    })

    it('reduces an AssemblyAI code to ISO 639-1', () => {
      expect(toIsoLanguage('en_us')).toBe('en')
      expect(toIsoLanguage('pt')).toBe('pt')
      expect(toIsoLanguage('EN-GB')).toBe('en')
      expect(toIsoLanguage(undefined)).toBeUndefined()
      expect(toIsoLanguage('_')).toBeUndefined()
    })
  })

  describe('speaker labels', () => {
    it('numbers speakers by first appearance within one labeler', () => {
      const label = createSpeakerLabeler()
      expect(['C', 'A', 'C', 'B', 'A'].map(label)).toEqual([
        'speaker_0',
        'speaker_1',
        'speaker_0',
        'speaker_2',
        'speaker_1',
      ])
      expect(label(undefined)).toBeUndefined()
    })

    it('starts over for each labeler (labels are per call)', () => {
      expect(createSpeakerLabeler()('B')).toBe('speaker_0')
      expect(createSpeakerLabeler()('B')).toBe('speaker_0')
    })
  })

  describe('toWords() / toSegments()', () => {
    const spans = [
      { text: 'Hi', start: 250, end: 650, speaker: 'B' },
      { text: 'there', start: 700, end: 1000, speaker: undefined },
    ]

    it('converts milliseconds to seconds and adds speakers only with a labeler', () => {
      expect(toWords(spans)).toEqual([
        { word: 'Hi', start: 0.25, end: 0.65 },
        { word: 'there', start: 0.7, end: 1 },
      ])
      expect(toWords(spans, createSpeakerLabeler())).toEqual([
        { word: 'Hi', start: 0.25, end: 0.65, speaker: 'speaker_0' },
        { word: 'there', start: 0.7, end: 1 },
      ])
      expect(toSegments(spans, createSpeakerLabeler())).toEqual([
        { id: 0, start: 0.25, end: 0.65, text: 'Hi', speaker: 'speaker_0' },
        { id: 1, start: 0.7, end: 1, text: 'there' },
      ])
    })
  })
})
