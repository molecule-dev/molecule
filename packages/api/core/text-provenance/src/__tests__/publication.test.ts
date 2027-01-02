import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import ts from 'typescript'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { AgentSession } from '@molecule/api-agent-transcript'
import { unbond } from '@molecule/api-bond'

import {
  collectAuthorshipModels,
  createAttributionProjection,
  createPublishedProvenance,
  projectAuxiliarySpans,
  projectPublishedProvenance,
  ProvenancePublicationError,
  serializeAttributionProjection,
  withAuxiliaryContent,
  withPublishedAuxiliary,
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

  it('never substitutes an unrelated session model when a matched AI span lacks model metadata', () => {
    const paragraphs = [
      'Human intro line.',
      'Drafted by a session whose transcript omitted model metadata.',
      'Drafted by a second session with an explicit model.',
    ]
    const sessionMissingModel: AgentSession = {
      format: 'markdown-chat',
      harness: 'Markdown chat',
      turns: [
        { role: 'user', text: 'Write paragraph one.', files: [] },
        { role: 'assistant', text: paragraphs[1]!, files: [] },
      ],
    }
    const unrelatedSessionWithModel: AgentSession = {
      format: 'codex',
      harness: 'Codex CLI',
      model: 'unrelated-session-model-v9',
      turns: [
        { role: 'user', text: 'Write something unrelated.', files: [] },
        {
          role: 'assistant',
          text: 'Completely unrelated content not present in the article.',
          model: 'unrelated-session-model-v9',
          files: [],
        },
      ],
    }
    const secondMatchingSession: AgentSession = {
      format: 'claude-code',
      harness: 'Claude Code',
      model: 'matched-model-v2',
      turns: [
        { role: 'user', text: 'Write paragraph two.', files: [] },
        { role: 'assistant', text: paragraphs[2]!, model: 'matched-model-v2', files: [] },
      ],
    }

    const provider: TextProvenanceProvider = {
      attribute: ({ paragraphs: ps }) => ({
        paragraphs: [
          { index: 0, origin: 'human', words: 3, aiWords: 0 },
          {
            index: 1,
            origin: 'ai',
            words: 9,
            aiWords: 9,
            prompt: 'Write paragraph one.',
            source: { session: 0, turn: 1 },
          },
          {
            index: 2,
            origin: 'ai',
            words: 9,
            aiWords: 9,
            prompt: 'Write paragraph two.',
            model: 'matched-model-v2',
            source: { session: 2, turn: 1 },
          },
        ],
        words: ps.length > 0 ? 21 : 0,
        aiWords: 18,
        aiShare: 18 / 21,
        prompts: ['Write paragraph one.', 'Write paragraph two.'],
      }),
    }

    // Strict mode (default) rejects unit 1 instead of borrowing unrelated-session-model-v9 or downgrading.
    let strictError: unknown
    try {
      createPublishedProvenance({
        paragraphs,
        sessions: [sessionMissingModel, unrelatedSessionWithModel, secondMatchingSession],
        provider,
      })
    } catch (error) {
      strictError = error
    }
    expect(strictError).toBeInstanceOf(ProvenancePublicationError)
    const pubErr = strictError as ProvenancePublicationError
    expect(pubErr.diagnostics).toEqual([
      {
        unitIndex: 1,
        missing: ['model'],
        message: 'unit 1 has missing model',
      },
    ])

    // Lenient mode preserves unit 1 as origin: 'ai' with no model, never substitutes the unrelated model,
    // and keeps accurate totals over all original units.
    const lenient = createPublishedProvenance({
      paragraphs,
      sessions: [sessionMissingModel, unrelatedSessionWithModel, secondMatchingSession],
      provider,
      mode: 'lenient',
    })
    expect(lenient.words).toBe(21)
    expect(lenient.aiWords).toBe(18)
    expect(lenient.aiShare).toBeCloseTo(18 / 21)
    expect(lenient.models).toEqual(['matched-model-v2'])
    expect(lenient.models).not.toContain('unrelated-session-model-v9')
    expect(lenient.spans[1]).toEqual({
      index: 1,
      text: paragraphs[1],
      origin: 'ai',
      words: 9,
      aiWords: 9,
      prompt: 'Write paragraph one.',
    })
    expect('model' in lenient.spans[1]!).toBe(false)
    expect(lenient.spans[2]).toEqual({
      index: 2,
      text: paragraphs[2],
      origin: 'ai',
      words: 9,
      aiWords: 9,
      prompt: 'Write paragraph two.',
      model: 'matched-model-v2',
    })
  })

  it('recomputes accurate original totals when stale Attribution or projection totals disagree with spans', () => {
    const paragraphs = [
      'Human paragraph with four words.',
      'Second paragraph downgraded to human.',
      'Third paragraph authored by AI.',
    ]
    // Simulate a stale Attribution where unit 1 was downgraded to 'human' without updating top-level totals/prompts.
    const staleAttribution: Attribution = {
      paragraphs: [
        { index: 0, origin: 'human', words: 5, aiWords: 0 },
        { index: 1, origin: 'human', words: 5, aiWords: 5 },
        {
          index: 2,
          origin: 'ai',
          words: 5,
          aiWords: 5,
          prompt: 'Write paragraph three.',
          model: 'author-v1',
        },
      ],
      words: 15,
      aiWords: 10, // stale: includes downgraded unit 1
      aiShare: 10 / 15, // stale
      prompts: ['Stale downgraded prompt.', 'Write paragraph three.'],
    }

    const projection = createAttributionProjection({ paragraphs, attribution: staleAttribution })
    expect(projection.words).toBe(15)
    expect(projection.aiWords).toBe(5)
    expect(projection.aiShare).toBeCloseTo(5 / 15)
    expect(projection.prompts).toEqual(['Write paragraph three.'])

    const dto = createPublishedProvenance({ paragraphs, attribution: staleAttribution })
    expect(dto.words).toBe(15)
    expect(dto.aiWords).toBe(5)
    expect(dto.aiShare).toBeCloseTo(5 / 15)
    expect(dto.models).toEqual(['author-v1'])
    expect(dto.prompts).toEqual(['Write paragraph three.'])
    expect(dto.spans.map((s) => s.origin)).toEqual(['human', 'human', 'ai'])

    // Stale JSON-restored projection with inflated aiWords / aiShare is also reconciled on serialization.
    const staleProjection: DocumentAttributionProjection = {
      units: [
        { index: 0, text: paragraphs[0]!, origin: 'human', words: 5, aiWords: 0 },
        { index: 1, text: paragraphs[1]!, origin: 'human', words: 5, aiWords: 0 },
      ],
      words: 99,
      aiWords: 50,
      aiShare: 0.5,
      prompts: ['Orphan prompt'],
      auxiliary: [],
    }
    const reconciled = serializeAttributionProjection(staleProjection)
    expect(reconciled.words).toBe(10)
    expect(reconciled.aiWords).toBe(0)
    expect(reconciled.aiShare).toBe(0)
    expect(reconciled.models).toEqual([])
    expect(reconciled.prompts).toEqual([])
  })

  it('projects available generated auxiliary spans alongside original spans while keeping original totals and models strictly isolated', () => {
    const paragraphs = [
      'Original human authored opening section.',
      'Original AI authored implementation section.',
    ]
    const attribution: Attribution = {
      paragraphs: [
        { index: 0, origin: 'human', words: 5, aiWords: 0 },
        {
          index: 1,
          origin: 'ai',
          words: 5,
          aiWords: 5,
          prompt: 'Describe the implementation.',
          model: 'author-model-v1',
        },
      ],
      words: 10,
      aiWords: 5,
      aiShare: 0.5,
      prompts: ['Describe the implementation.'],
    }

    const baseDto = createPublishedProvenance({ paragraphs, attribution })
    const withAuxDto = withPublishedAuxiliary(baseDto, [
      {
        id: 'sum-0',
        kind: 'summary',
        sectionId: 'opening',
        contentHash: 'hash-0',
        text: 'Concise summary of the opening section.',
        model: 'summary-model-v2',
        prompt: 'section-tldr-v1',
        unitIndex: 0,
      },
      {
        id: 'sum-1',
        kind: 'summary',
        sectionId: 'implementation',
        contentHash: 'hash-1',
        available: false,
        reason: 'provider-missing',
        unitIndex: 1,
      },
      {
        id: 'note-1',
        kind: 'note',
        sectionId: 'implementation',
        contentHash: 'hash-2',
        text: 'Side note generated by another model.',
        model: 'unknown',
        unitIndex: 1,
      },
    ])

    // Original totals, models, prompts, and spans are strictly identical before and after attaching auxiliary items.
    expect(withAuxDto.version).toBe(1)
    expect(withAuxDto.words).toBe(10)
    expect(withAuxDto.aiWords).toBe(5)
    expect(withAuxDto.aiShare).toBe(0.5)
    expect(withAuxDto.models).toEqual(['author-model-v1'])
    expect(withAuxDto.prompts).toEqual(['Describe the implementation.'])
    expect(withAuxDto.spans).toEqual(baseDto.spans)
    expect(Object.isFrozen(withAuxDto)).toBe(true)
    expect(Object.isFrozen(withAuxDto.auxiliary)).toBe(true)

    // DTO JSON retains both available and unavailable auxiliary records, with placeholder model stripped.
    expect(withAuxDto.auxiliary).toHaveLength(3)
    expect(withAuxDto.auxiliary[1]).toEqual({
      id: 'sum-1',
      kind: 'summary',
      sectionId: 'implementation',
      contentHash: 'hash-1',
      unitIndex: 1,
      available: false,
      reason: 'provider-missing',
    })
    expect('model' in withAuxDto.auxiliary[2]!).toBe(false)

    // Typed auxiliary span projection exposes ONLY available items alongside original spans.
    const view = projectPublishedProvenance(withAuxDto)
    expect(Object.isFrozen(view)).toBe(true)
    expect(Object.isFrozen(view.auxiliarySpans)).toBe(true)
    expect(Object.isFrozen(view.auxiliarySpans[0])).toBe(true)
    expect(view.provenance).toBe(withAuxDto)
    expect(view.spans).toBe(withAuxDto.spans)
    expect(view.auxiliarySpans).toEqual([
      {
        id: 'sum-0',
        kind: 'summary',
        origin: 'ai',
        auxiliary: true,
        text: 'Concise summary of the opening section.',
        words: 6,
        sectionId: 'opening',
        contentHash: 'hash-0',
        model: 'summary-model-v2',
        prompt: 'section-tldr-v1',
        unitIndex: 0,
      },
      {
        id: 'note-1',
        kind: 'note',
        origin: 'ai',
        auxiliary: true,
        text: 'Side note generated by another model.',
        words: 6,
        sectionId: 'implementation',
        contentHash: 'hash-2',
        unitIndex: 1,
      },
    ])
    expect(projectAuxiliarySpans(withAuxDto)).toEqual(view.auxiliarySpans)

    // Clearing auxiliary items preserves original authorship and yields empty auxiliarySpans.
    const cleared = withPublishedAuxiliary(withAuxDto, [])
    expect(cleared.words).toBe(10)
    expect(cleared.aiWords).toBe(5)
    expect(cleared.models).toEqual(['author-model-v1'])
    expect(projectAuxiliarySpans(cleared)).toEqual([])

    // Strict mode on withPublishedAuxiliary rejects available: true without text; lenient normalizes it.
    expect(() =>
      withPublishedAuxiliary(baseDto, [{ id: 'bad', kind: 'summary', available: true }]),
    ).toThrow(ProvenancePublicationError)
    const lenientAux = withPublishedAuxiliary(
      baseDto,
      [{ id: 'bad', kind: 'summary', available: true }],
      { mode: 'lenient' },
    )
    expect(lenientAux.auxiliary).toEqual([{ id: 'bad', kind: 'summary', available: false }])
    expect(projectAuxiliarySpans(lenientAux)).toEqual([])

    // Zero-session document with auxiliary items keeps 0 AI share and empty models.
    const humanOnlyWithAux = createPublishedProvenance({
      paragraphs: ['Purely human prose across five words.'],
      sessions: [],
      auxiliary: [
        {
          id: 'sum-human',
          kind: 'summary',
          sectionId: 'lead',
          contentHash: 'h-lead',
          text: 'Summary written by summarizer.',
          model: 'summary-only-model',
          unitIndex: 0,
        },
      ],
    })
    expect(humanOnlyWithAux.words).toBe(6)
    expect(humanOnlyWithAux.aiWords).toBe(0)
    expect(humanOnlyWithAux.aiShare).toBe(0)
    expect(humanOnlyWithAux.models).toEqual([])
    expect(humanOnlyWithAux.spans.every((s) => s.origin === 'human')).toBe(true)
    expect(projectAuxiliarySpans(humanOnlyWithAux)).toHaveLength(1)
  })

  it('leads src/index.ts Quick Start with createPublishedProvenance and contains zero em-dashes', () => {
    const indexSrc = readFileSync(join(__dirname, '..', 'index.ts'), 'utf8')
    const projectionSrc = readFileSync(join(__dirname, '..', 'projection.ts'), 'utf8')
    const typesSrc = readFileSync(join(__dirname, '..', 'types.ts'), 'utf8')

    expect(indexSrc).not.toContain('\u2014')
    expect(projectionSrc).not.toContain('\u2014')
    expect(typesSrc).not.toContain('\u2014')

    const firstExampleMatch = indexSrc.match(/@example\s*\n\s*\*\s*```typescript\n([\s\S]*?)```/)
    expect(firstExampleMatch).not.toBeNull()
    const quickStart = firstExampleMatch![1]!
      .split('\n')
      .map((line) => line.replace(/^\s*\*\s?/, ''))
      .join('\n')
      .trim()
    expect(quickStart).toContain('createPublishedProvenance(')
    expect(quickStart.length).toBeLessThan(750)
  })

  it('compiles and runs the single documented return-type mapping example with distinct variable names and verifies human, AI, and auxiliary isolation', async () => {
    const srcDir = join(__dirname, '..')
    const indexSrc = readFileSync(join(srcDir, 'index.ts'), 'utf8')
    const moduleDoc = indexSrc.slice(0, indexSrc.indexOf('*/'))

    const exampleMatches = [...moduleDoc.matchAll(/@example[\s\S]*?```typescript\n([\s\S]*?)```/g)]
    expect(exampleMatches).toHaveLength(1)
    const rawExample = exampleMatches[0]![1]!
      .split('\n')
      .map((line) => line.replace(/^\s*\*\s?/, ''))
      .join('\n')
      .trim()

    // Documented example uses distinct variable names and demonstrates all three return shapes.
    expect(rawExample).toContain('attributeText(')
    expect(rawExample).toContain('createAttributionProjection(')
    expect(rawExample).toContain('createPublishedProvenance(')
    expect(rawExample).toContain('.paragraphs[0]!.index')
    expect(rawExample).toContain('.units[0]!.text')
    expect(rawExample).toContain('.spans[0]!.text')
    expect(rawExample).toContain('auxiliary')

    // 1. Strict TypeScript compile check of the documented @example against local sources.
    const tempDir = mkdtempSync(join(tmpdir(), 'mol-text-prov-doc-'))
    try {
      const indexTsPath = join(srcDir, 'index.ts')
      const stubOverlapPath = join(tempDir, 'overlap-stub.ts')
      writeFileSync(
        stubOverlapPath,
        [
          `import type { TextProvenanceProvider } from ${JSON.stringify(indexTsPath.replace(/\.ts$/, '.js'))}`,
          'export const provider: TextProvenanceProvider = {',
          '  attribute: ({ paragraphs }) => ({',
          '    paragraphs: paragraphs.map((p, index) => ({ index, origin: "human" as const, words: p.trim().split(/\\s+/).filter(Boolean).length, aiWords: 0 })),',
          '    words: paragraphs.reduce((s, p) => s + p.trim().split(/\\s+/).filter(Boolean).length, 0),',
          '    aiWords: 0,',
          '    aiShare: 0,',
          '    prompts: [],',
          '  }),',
          '}',
        ].join('\n'),
        'utf8',
      )
      const rewritten = rawExample
        .replace(
          "'@molecule/api-text-provenance'",
          JSON.stringify(indexTsPath.replace(/\.ts$/, '.js')),
        )
        .replace(
          "'@molecule/api-text-provenance-overlap'",
          JSON.stringify(stubOverlapPath.replace(/\.ts$/, '.js')),
        )
      const exampleFile = join(tempDir, 'worked-example.mts')
      writeFileSync(exampleFile, `${rewritten}\nexport {}\n`, 'utf8')

      const nodeTypesRoot = join(srcDir, '..', '..', '..', '..', '..', 'node_modules', '@types')
      const program = ts.createProgram([exampleFile], {
        target: ts.ScriptTarget.ES2022,
        module: ts.ModuleKind.NodeNext,
        moduleResolution: ts.ModuleResolutionKind.NodeNext,
        typeRoots: [nodeTypesRoot],
        types: ['node'],
        strict: true,
        noEmit: true,
        skipLibCheck: true,
      })
      const diagnostics = ts
        .getPreEmitDiagnostics(program)
        .filter((d) => d.file?.fileName === exampleFile)
      expect(diagnostics.map((d) => ts.flattenDiagnosticMessageText(d.messageText, '\n'))).toEqual(
        [],
      )

      // 2. Transpile and execute the worked example against live package exports.
      const provMod = await import('../index.js')
      const stubOverlapProvider: TextProvenanceProvider = {
        attribute: ({ paragraphs }) => ({
          paragraphs: paragraphs.map((p, index) => ({
            index,
            origin: 'human',
            words: p.trim().split(/\s+/).filter(Boolean).length,
            aiWords: 0,
          })),
          words: paragraphs.reduce((s, p) => s + p.trim().split(/\s+/).filter(Boolean).length, 0),
          aiWords: 0,
          aiShare: 0,
          prompts: [],
        }),
      }
      const { outputText } = ts.transpileModule(rawExample, {
        compilerOptions: {
          target: ts.ScriptTarget.ES2022,
          module: ts.ModuleKind.CommonJS,
        },
      })
      const customRequire = (specifier: string): unknown => {
        if (specifier === '@molecule/api-text-provenance') return provMod
        if (specifier === '@molecule/api-text-provenance-overlap') {
          return { provider: stubOverlapProvider }
        }
        throw new Error(`Unexpected import in worked example: ${specifier}`)
      }
      const runExample = new Function('require', 'exports', outputText) as (
        req: (id: string) => unknown,
        exportsObj: Record<string, unknown>,
      ) => void
      const logged: unknown[][] = []
      const logSpy = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
        logged.push(args)
      })
      try {
        runExample(customRequire, {})
      } finally {
        logSpy.mockRestore()
      }
      expect(logged).toHaveLength(1)
      expect(logged[0]).toEqual([
        'Human authored prose.',
        'Human authored prose.',
        'Human authored prose.',
        1,
      ])
    } finally {
      rmSync(tempDir, { recursive: true, force: true })
    }

    // 3. Verify stable totals across human + AI-attributed + auxiliary units and key absence on published spans.
    const mixedAttribution: Attribution = {
      paragraphs: [
        { index: 0, origin: 'human', words: 4, aiWords: 0 },
        {
          index: 1,
          origin: 'ai',
          words: 6,
          aiWords: 6,
          prompt: 'Write section body.',
          model: 'author-m1',
          source: { session: 0, turn: 2 },
        },
      ],
      words: 10,
      aiWords: 6,
      aiShare: 0.6,
      prompts: ['Write section body.'],
    }
    const paragraphs = ['Human opening four words.', 'Assistant drafted six word body here.']
    const withoutAux = createPublishedProvenance({ paragraphs, attribution: mixedAttribution })
    const withAux = withPublishedAuxiliary(withoutAux, [
      {
        id: 'sum-sec',
        kind: 'summary',
        sectionId: 'sec-1',
        contentHash: 'sha-sec-1',
        text: 'Auxiliary summary copy.',
        model: 'aux-summary-model',
        prompt: 'section-tldr-v1',
        unitIndex: 1,
      },
      {
        id: 'sum-missing',
        kind: 'summary',
        sectionId: 'sec-2',
        available: false,
        reason: 'provider-missing',
      },
    ])
    expect(withAux.words).toBe(withoutAux.words)
    expect(withAux.aiWords).toBe(withoutAux.aiWords)
    expect(withAux.aiShare).toBe(withoutAux.aiShare)
    expect(withAux.models).toEqual(['author-m1'])
    expect(withAux.prompts).toEqual(['Write section body.'])
    expect('units' in withAux).toBe(false)
    expect('paragraphs' in withAux).toBe(false)
    expect('source' in withAux.spans[1]!).toBe(false)
    expect(projectAuxiliarySpans(withAux)).toHaveLength(1)
  })

  it('documents prompt and model as optional on PublishedProvenanceSpan, omitted on human spans, and required only on strict AI spans', () => {
    const paragraphs = ['Human authored span.', 'AI span missing model.']
    const partialAttribution: Attribution = {
      paragraphs: [
        { index: 0, origin: 'human', words: 3, aiWords: 0 },
        { index: 1, origin: 'ai', words: 4, aiWords: 4, prompt: 'Draft AI span.' },
      ],
      words: 7,
      aiWords: 4,
      aiShare: 4 / 7,
      prompts: ['Draft AI span.'],
    }

    // Human span in strict publication has neither prompt nor model.
    const humanOnly = createPublishedProvenance({ paragraphs: [paragraphs[0]!], sessions: [] })
    expect(humanOnly.spans[0]?.origin).toBe('human')
    expect('prompt' in humanOnly.spans[0]!).toBe(false)
    expect('model' in humanOnly.spans[0]!).toBe(false)

    // Lenient AI span omits unresolved model while strict mode rejects it.
    const lenient = createPublishedProvenance({
      paragraphs,
      attribution: partialAttribution,
      mode: 'lenient',
    })
    expect('prompt' in lenient.spans[0]!).toBe(false)
    expect('model' in lenient.spans[0]!).toBe(false)
    expect(lenient.spans[1]?.origin).toBe('ai')
    expect('model' in lenient.spans[1]!).toBe(false)
    expect(() =>
      createPublishedProvenance({ paragraphs, attribution: partialAttribution, mode: 'strict' }),
    ).toThrow(ProvenancePublicationError)

    // Return-Type Mapping table must spell prompt?/model? as optional on PublishedProvenanceSpan
    // and explicitly narrow required prompt/model to StrictPublishedProvenanceSpan AI spans.
    const indexSrc = readFileSync(join(__dirname, '..', 'index.ts'), 'utf8')
    const tableRow = indexSrc.split('\n').find((line) => line.includes('PublishedProvenanceSpan'))
    expect(tableRow).toBeDefined()
    expect(tableRow).not.toContain('`aiWords`, `prompt`, `model`)')
    expect(tableRow).toContain('`prompt?`, `model?`')
    expect(tableRow).toMatch(/human/i)
    expect(tableRow).toMatch(/StrictPublishedProvenanceSpan/i)
  })
})
