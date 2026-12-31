import { beforeEach, describe, expect, it } from 'vitest'

import { unbond } from '@molecule/api-bond'

import {
  collectAuthorshipModels,
  createAttributionProjection,
  createPublishedProvenance,
  ProvenancePublicationError,
  serializeAttributionProjection,
  withAuxiliaryContent,
} from '../projection.js'
import { setProvider } from '../provider.js'
import type {
  Attribution,
  DocumentAttributionProjection,
  TextProvenanceProvider,
} from '../types.js'

describe('public provenance projection serializer (M2)', () => {
  beforeEach(() => {
    unbond('text-provenance')
  })

  it('enforces real original word counts when sessions is empty (with or without a bonded provider)', () => {
    const paragraphs = [
      'Human authored opening paragraph with six words.',
      'Second human paragraph with [a link](https://example.com/path) and five more words.',
    ]

    // 1. Unbonded empty-session call computes exact real word counts, 0 AI words, empty models.
    const unbonded = createPublishedProvenance({
      paragraphs,
      sessions: [],
    })
    expect(unbonded.version).toBe(1)
    expect(unbonded.words).toBe(17)
    expect(unbonded.aiWords).toBe(0)
    expect(unbonded.aiShare).toBe(0)
    expect(unbonded.models).toEqual([])
    expect(unbonded.prompts).toEqual([])
    expect(unbonded.auxiliary).toEqual([])
    expect(unbonded.spans).toEqual([
      {
        index: 0,
        text: paragraphs[0],
        origin: 'human',
        words: 7,
        aiWords: 0,
      },
      {
        index: 1,
        text: paragraphs[1],
        origin: 'human',
        words: 10,
        aiWords: 0,
      },
    ])

    // 2. Even if a custom provider erroneously reports words: 0 on non-empty human prose,
    //    both projection and serializer enforce real original word counts (never 0).
    const brokenZeroProvider: TextProvenanceProvider = {
      attribute: ({ paragraphs: ps }) => ({
        paragraphs: ps.map((_p, index) => ({ index, origin: 'human', words: 0, aiWords: 0 })),
        words: 0,
        aiWords: 0,
        aiShare: 0,
        prompts: [],
      }),
    }
    setProvider(brokenZeroProvider)
    const repaired = createPublishedProvenance({ paragraphs, sessions: [] })
    expect(repaired.words).toBe(17)
    expect(repaired.aiWords).toBe(0)
    expect(repaired.aiShare).toBe(0)
    expect(repaired.models).toEqual([])

    // 3. Stale JSON-restored projection with words: 0 is also repaired during serialization.
    const staleZeroed: DocumentAttributionProjection = {
      units: [{ index: 0, text: 'Four real human words.', origin: 'human', words: 0, aiWords: 0 }],
      words: 0,
      aiWords: 0,
      aiShare: 0,
      prompts: [],
      auxiliary: [],
    }
    const serialized = serializeAttributionProjection(staleZeroed)
    expect(serialized.words).toBe(4)
    expect(serialized.spans[0]?.words).toBe(4)
    expect(serialized.aiWords).toBe(0)
    expect(serialized.models).toEqual([])

    // 4. Genuinely empty document reports 0 cleanly.
    const emptyDoc = createPublishedProvenance({ paragraphs: [], sessions: [] })
    expect(emptyDoc).toEqual({
      version: 1,
      words: 0,
      aiWords: 0,
      aiShare: 0,
      models: [],
      prompts: [],
      spans: [],
      auxiliary: [],
    })
  })

  it('preserves multiple models on same and different prompts and deduplicates repeated identical prompts', () => {
    const paragraphs = [
      'Human intro line.',
      'First model response to shared prompt.',
      'Second model response to the exact same shared prompt.',
      'First model response to a second distinct prompt.',
      'Third model follow-up to the second distinct prompt.',
    ]
    const attribution: Attribution = {
      paragraphs: [
        { index: 0, origin: 'human', words: 3, aiWords: 0 },
        {
          index: 1,
          origin: 'ai',
          words: 6,
          aiWords: 6,
          prompt: 'Explain the cache layout.',
          model: 'model-alpha-v1',
          source: { session: 0, turn: 1 },
        },
        {
          index: 2,
          origin: 'ai',
          words: 9,
          aiWords: 8,
          prompt: 'Explain the cache layout.',
          model: 'model-beta-v2',
          source: { session: 1, turn: 1 },
        },
        {
          index: 3,
          origin: 'ai',
          words: 8,
          aiWords: 8,
          prompt: 'Describe rollback safety.',
          model: 'model-alpha-v1',
          source: { session: 0, turn: 3 },
        },
        {
          index: 4,
          origin: 'ai',
          words: 8,
          aiWords: 7,
          prompt: 'Describe rollback safety.',
          model: 'model-gamma-v3',
          source: { session: 2, turn: 1 },
        },
      ],
      words: 34,
      aiWords: 31,
      aiShare: 31 / 34,
      prompts: ['Explain the cache layout.', 'Describe rollback safety.'],
    }

    const dto = createPublishedProvenance({ paragraphs, attribution })

    expect(dto.words).toBe(34)
    expect(dto.aiWords).toBe(31)
    expect(dto.aiShare).toBeCloseTo(31 / 34)
    // Distinct models in first-appearance order across original AI units.
    expect(dto.models).toEqual(['model-alpha-v1', 'model-beta-v2', 'model-gamma-v3'])
    // Repeated identical prompts appear once in top-level prompts in first-appearance order.
    expect(dto.prompts).toEqual(['Explain the cache layout.', 'Describe rollback safety.'])
    // Every AI span preserves its own prompt and model, and never leaks internal `source`.
    expect(dto.spans).toEqual([
      { index: 0, text: paragraphs[0], origin: 'human', words: 3, aiWords: 0 },
      {
        index: 1,
        text: paragraphs[1],
        origin: 'ai',
        words: 6,
        aiWords: 6,
        prompt: 'Explain the cache layout.',
        model: 'model-alpha-v1',
      },
      {
        index: 2,
        text: paragraphs[2],
        origin: 'ai',
        words: 9,
        aiWords: 8,
        prompt: 'Explain the cache layout.',
        model: 'model-beta-v2',
      },
      {
        index: 3,
        text: paragraphs[3],
        origin: 'ai',
        words: 8,
        aiWords: 8,
        prompt: 'Describe rollback safety.',
        model: 'model-alpha-v1',
      },
      {
        index: 4,
        text: paragraphs[4],
        origin: 'ai',
        words: 8,
        aiWords: 7,
        prompt: 'Describe rollback safety.',
        model: 'model-gamma-v3',
      },
    ])
    for (const span of dto.spans) {
      expect('source' in span).toBe(false)
    }
  })

  it('rejects missing or placeholder AI metadata in strict mode and preserves AI origin without stamping "unknown" in lenient mode', () => {
    const paragraphs = [
      'Human opening.',
      'AI paragraph missing its prompt.',
      'AI paragraph missing its model.',
      'AI paragraph with placeholder unknown model.',
      'AI paragraph with valid metadata.',
    ]
    const attribution: Attribution = {
      paragraphs: [
        { index: 0, origin: 'human', words: 2, aiWords: 0 },
        { index: 1, origin: 'ai', words: 5, aiWords: 5, model: 'model-a' },
        { index: 2, origin: 'ai', words: 5, aiWords: 5, prompt: 'Draft unit two.' },
        {
          index: 3,
          origin: 'ai',
          words: 6,
          aiWords: 6,
          prompt: 'Draft unit three.',
          model: 'Unknown',
        },
        {
          index: 4,
          origin: 'ai',
          words: 5,
          aiWords: 5,
          prompt: 'Draft unit four.',
          model: 'model-real-v1',
        },
      ],
      words: 23,
      aiWords: 21,
      aiShare: 21 / 23,
      prompts: ['Draft unit two.', 'Draft unit three.', 'Draft unit four.'],
    }

    const projection = createAttributionProjection({ paragraphs, attribution })

    // Strict mode (default) rejects ALL three unresolved units with structured diagnostics.
    let caught: unknown
    try {
      serializeAttributionProjection(projection)
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(ProvenancePublicationError)
    const pubErr = caught as ProvenancePublicationError
    expect(pubErr.diagnostics).toHaveLength(3)
    expect(pubErr.diagnostics[0]).toMatchObject({ unitIndex: 1, missing: ['prompt'] })
    expect(pubErr.diagnostics[1]).toMatchObject({ unitIndex: 2, missing: ['model'] })
    expect(pubErr.diagnostics[2]).toMatchObject({
      unitIndex: 3,
      missing: ['model'],
      model: 'Unknown',
    })
    expect(pubErr.message).toContain('unit 1')
    expect(pubErr.message).toContain('unit 2')
    expect(pubErr.message).toContain('unit 3')
    expect(pubErr.message).toContain('Unknown')

    // Explicit strict: true and mode: 'strict' behave identically.
    expect(() => serializeAttributionProjection(projection, { mode: 'strict' })).toThrow(
      ProvenancePublicationError,
    )
    expect(() => serializeAttributionProjection(projection, { strict: true })).toThrow(
      ProvenancePublicationError,
    )

    // Lenient mode NEVER downgrades unresolved AI units to 'human' and NEVER stamps 'unknown'.
    const lenient = serializeAttributionProjection(projection, { mode: 'lenient' })
    expect(lenient.aiWords).toBe(21)
    expect(lenient.models).toEqual(['model-a', 'model-real-v1'])
    expect(lenient.models).not.toContain('Unknown')
    expect(lenient.models).not.toContain('unknown')
    expect(lenient.prompts).toEqual(['Draft unit two.', 'Draft unit three.', 'Draft unit four.'])

    expect(lenient.spans[1]).toEqual({
      index: 1,
      text: paragraphs[1],
      origin: 'ai',
      words: 5,
      aiWords: 5,
      model: 'model-a',
    })
    expect('prompt' in lenient.spans[1]!).toBe(false)

    expect(lenient.spans[2]).toEqual({
      index: 2,
      text: paragraphs[2],
      origin: 'ai',
      words: 5,
      aiWords: 5,
      prompt: 'Draft unit two.',
    })
    expect('model' in lenient.spans[2]!).toBe(false)

    expect(lenient.spans[3]).toEqual({
      index: 3,
      text: paragraphs[3],
      origin: 'ai',
      words: 6,
      aiWords: 6,
      prompt: 'Draft unit three.',
    })
    expect('model' in lenient.spans[3]!).toBe(false)

    // collectAuthorshipModels also excludes placeholder model values.
    expect(collectAuthorshipModels(projection)).toEqual(['model-a', 'model-real-v1'])

    // Conflicting mode + strict flags fail fast.
    expect(() =>
      serializeAttributionProjection(projection, { mode: 'strict', strict: false }),
    ).toThrow(RangeError)
  })

  it('keeps auxiliary-only models strictly out of primary models and spans, and distinguishes sectionId from contentHash', () => {
    const paragraphs = [
      'Purely human authored opening section.',
      'Second purely human authored section body.',
    ]
    const base = createAttributionProjection({ paragraphs, sessions: [] })
    const withAux = withAuxiliaryContent(base, [
      {
        id: 'summary:intro',
        kind: 'summary',
        sectionId: 'intro',
        contentHash: 'a'.repeat(64),
        text: 'Summarizes the opening section concisely.',
        model: 'auxiliary-summarizer-v1',
        prompt: 'section-tldr-v1',
        unitIndex: 0,
      },
      {
        id: 'summary:details',
        kind: 'summary',
        sectionId: 'details',
        contentHash: 'b'.repeat(64),
        available: false,
        reason: 'provider-missing',
        unitIndex: 1,
      },
    ])

    const dto = serializeAttributionProjection(withAux)

    // Primary authorship stays 100% human with zero authorship models.
    expect(dto.words).toBe(11)
    expect(dto.aiWords).toBe(0)
    expect(dto.aiShare).toBe(0)
    expect(dto.models).toEqual([])
    expect(dto.prompts).toEqual([])
    expect(dto.spans).toHaveLength(2)
    expect(dto.spans.every((s) => s.origin === 'human')).toBe(true)

    // Auxiliary items stay in dto.auxiliary with distinct sectionId vs contentHash.
    expect(dto.auxiliary).toEqual([
      {
        id: 'summary:intro',
        kind: 'summary',
        sectionId: 'intro',
        contentHash: 'a'.repeat(64),
        unitIndex: 0,
        available: true,
        text: 'Summarizes the opening section concisely.',
        model: 'auxiliary-summarizer-v1',
        prompt: 'section-tldr-v1',
      },
      {
        id: 'summary:details',
        kind: 'summary',
        sectionId: 'details',
        contentHash: 'b'.repeat(64),
        unitIndex: 1,
        available: false,
        reason: 'provider-missing',
      },
    ])
    const aux0 = dto.auxiliary[0]!
    const aux1 = dto.auxiliary[1]!
    expect(aux0.sectionId).toBe('intro')
    expect(aux0.contentHash).toBe('a'.repeat(64))
    expect(aux0.sectionId).not.toBe(aux0.contentHash)
    expect('text' in aux1).toBe(false)
    expect('model' in aux1).toBe(false)
    expect('prompt' in aux1).toBe(false)
  })

  it('emits clean public DTOs without leaking internal projection fields or arbitrary extra properties', () => {
    const dirtyProjection = {
      units: [
        {
          index: 0,
          text: 'Authored by AI.',
          origin: 'ai' as const,
          words: 3,
          aiWords: 3,
          prompt: 'Write one line.',
          model: 'author-model-v1',
          source: { session: 2, turn: 7 },
          internalDebugScore: 0.991,
        },
      ],
      words: 3,
      aiWords: 3,
      aiShare: 1,
      prompts: ['Write one line.'],
      auxiliary: [
        {
          id: 'aux-1',
          kind: 'summary',
          sectionId: 'sec-0',
          contentHash: 'c'.repeat(64),
          text: 'Short summary.',
          model: 'summary-model-v1',
          available: true,
          internalCachePath: '/tmp/secret.json',
        },
        {
          id: 'aux-2',
          kind: 'summary',
          sectionId: 'sec-1',
          contentHash: 'd'.repeat(64),
          text: 'Leaked stale text on unavailable row.',
          model: 'leaked-model',
          available: false,
          reason: 'cap-exceeded',
        },
      ],
      internalWorkspacePath: '/private/repo',
    }

    const dto = serializeAttributionProjection(
      dirtyProjection as unknown as DocumentAttributionProjection,
    )
    const serializedJson = JSON.stringify(dto)

    expect(serializedJson).not.toContain('internalDebugScore')
    expect(serializedJson).not.toContain('internalCachePath')
    expect(serializedJson).not.toContain('internalWorkspacePath')
    expect(serializedJson).not.toContain('Leaked stale text')
    expect(serializedJson).not.toContain('leaked-model')
    expect(Object.keys(dto)).toEqual([
      'version',
      'words',
      'aiWords',
      'aiShare',
      'models',
      'prompts',
      'spans',
      'auxiliary',
    ])
    expect(Object.keys(dto.spans[0]!)).toEqual([
      'index',
      'text',
      'origin',
      'words',
      'aiWords',
      'prompt',
      'model',
    ])
    expect(Object.isFrozen(dto)).toBe(true)
    expect(Object.isFrozen(dto.spans)).toBe(true)
    expect(Object.isFrozen(dto.spans[0])).toBe(true)
    expect(Object.isFrozen(dto.models)).toBe(true)
    expect(Object.isFrozen(dto.prompts)).toBe(true)
    expect(Object.isFrozen(dto.auxiliary)).toBe(true)
    expect(Object.isFrozen(dto.auxiliary[0])).toBe(true)
  })

  it('rejects contradictory available: true auxiliary items lacking text in strict mode and normalizes them in lenient mode', () => {
    const base = createAttributionProjection({
      paragraphs: ['Human line.'],
      sessions: [],
      auxiliary: [{ id: 'broken-aux', kind: 'summary', available: true }],
    })

    expect(() => serializeAttributionProjection(base, { mode: 'strict' })).toThrow(
      ProvenancePublicationError,
    )

    const lenient = serializeAttributionProjection(base, { mode: 'lenient' })
    expect(lenient.auxiliary).toEqual([{ id: 'broken-aux', kind: 'summary', available: false }])
  })
})
