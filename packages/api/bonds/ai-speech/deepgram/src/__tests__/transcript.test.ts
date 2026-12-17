/**
 * Tests for the `/listen` response mapping: parsing tolerance, speaker
 * renumbering, caption formatting and diarization spans.
 *
 * @module
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'

import {
  createSpeakerLabeler,
  emptyListen,
  formatTimestamp,
  parseListenResponse,
  toCaptions,
  toDiarizationSegments,
  toTranscribeResult,
} from '../transcript.js'
import { conversation, listenBody } from './helpers.js'

beforeEach(() => {
  vi.resetAllMocks()
})

describe('parseListenResponse()', () => {
  it.each([null, 'text', [], {}, { results: 'x' }])('rejects %j as not a /listen body', (body) => {
    expect(parseListenResponse(body)).toBeUndefined()
  })

  it('reads transcript, language, duration, words and utterances', () => {
    expect(parseListenResponse(listenBody(conversation))).toEqual({
      transcript: 'Hello there. Hi!',
      detectedLanguage: 'en',
      duration: 2,
      words: [
        { word: 'Hello', start: 0.08, end: 0.4, speaker: 1 },
        { word: 'there.', start: 0.42, end: 0.9, speaker: 1 },
        { word: 'Hi!', start: 1.5, end: 1.8, speaker: 0 },
      ],
      utterances: [
        { start: 0.08, end: 0.9, transcript: 'Hello there.', speaker: 1 },
        { start: 1.5, end: 1.8, transcript: 'Hi!', speaker: 0 },
      ],
    })
  })

  it('falls back to the raw word and drops malformed entries', () => {
    const parsed = parseListenResponse({
      results: {
        channels: [
          {
            alternatives: [
              {
                transcript: 'one two',
                words: [
                  { word: 'one', start: 0, end: 0.5, speaker: -1 },
                  { word: 'two', start: 'soon', end: 1 },
                  { start: 1, end: 2 },
                  'three',
                ],
              },
            ],
          },
        ],
        utterances: [
          { start: 0, end: 1 },
          { transcript: 'x', start: 0 },
        ],
      },
    })

    expect(parsed).toEqual({
      transcript: 'one two',
      words: [{ word: 'one', start: 0, end: 0.5 }],
      utterances: [],
    })
  })

  it('reads a body with no channels as an empty transcript', () => {
    expect(parseListenResponse({ results: {} })).toEqual(emptyListen())
  })
})

describe('createSpeakerLabeler()', () => {
  it('numbers speakers in order of first appearance', () => {
    const label = createSpeakerLabeler()

    expect([label(3), label(0), label(3), label(undefined), label(7)]).toEqual([
      'speaker_0',
      'speaker_1',
      'speaker_0',
      undefined,
      'speaker_2',
    ])
  })

  it('starts fresh for every call', () => {
    createSpeakerLabeler()(5)

    expect(createSpeakerLabeler()(9)).toBe('speaker_0')
  })
})

describe('formatTimestamp()', () => {
  it.each<[number, ',' | '.', string]>([
    [0, ',', '00:00:00,000'],
    [1.0004, ',', '00:00:01,000'],
    [59.9996, '.', '00:01:00.000'],
    [3661.5, '.', '01:01:01.500'],
    [-2, ',', '00:00:00,000'],
  ])('formats %s s with %j', (seconds, separator, expected) => {
    expect(formatTimestamp(seconds, separator)).toBe(expected)
  })
})

describe('toCaptions()', () => {
  it('falls back to one cue over the words when Deepgram sent no utterances', () => {
    const parsed = parseListenResponse(
      listenBody({ transcript: conversation.transcript, words: conversation.words }),
    )
    if (!parsed) throw new Error('fixture did not parse')

    expect(toCaptions(parsed, 'srt', false)).toBe(
      '1\n00:00:00,080 --> 00:00:01,800\nHello there. Hi!\n',
    )
  })

  it('prefixes SRT cues with the speaker when diarized', () => {
    const parsed = parseListenResponse(listenBody(conversation))
    if (!parsed) throw new Error('fixture did not parse')

    expect(toCaptions(parsed, 'srt', true)).toBe(
      '1\n00:00:00,080 --> 00:00:00,900\nspeaker_0: Hello there.\n\n' +
        '2\n00:00:01,500 --> 00:00:01,800\nspeaker_1: Hi!\n',
    )
  })
})

describe('toTranscribeResult()', () => {
  it('omits language and duration when Deepgram sent neither', () => {
    expect(
      toTranscribeResult(emptyListen(), {
        format: 'verbose_json',
        words: true,
        segments: false,
        diarize: false,
      }),
    ).toEqual({ text: '', words: [] })
  })
})

describe('toDiarizationSegments()', () => {
  it('merges consecutive words per speaker and skips unlabeled words', () => {
    expect(
      toDiarizationSegments([
        { word: 'a', start: 0, end: 1, speaker: 2 },
        { word: 'b', start: 1, end: 2 },
        { word: 'c', start: 2, end: 3, speaker: 2 },
        { word: 'd', start: 3, end: 4, speaker: 0 },
        { word: 'e', start: 4, end: 5, speaker: 2 },
      ]),
    ).toEqual([
      { start: 0, end: 3, speaker: 'speaker_0' },
      { start: 3, end: 4, speaker: 'speaker_1' },
      { start: 4, end: 5, speaker: 'speaker_0' },
    ])
  })

  it('returns no spans when no word is labeled', () => {
    expect(toDiarizationSegments([{ word: 'a', start: 0, end: 1 }])).toEqual([])
  })
})
