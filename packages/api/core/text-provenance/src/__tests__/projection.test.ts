import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import {
  appendAuxiliaryContent,
  collectAuthorshipModels,
  createAttributionProjection,
  createPublishedProvenance,
  projectPublishedProvenance,
  withAuxiliaryContent,
} from '../projection.js'
import { attributeText, setProvider } from '../provider.js'
import type { Attribution, TextProvenanceProvider } from '../types.js'

const sampleAttribution: Attribution = {
  paragraphs: [
    { index: 0, origin: 'human', words: 4, aiWords: 0 },
    {
      index: 1,
      origin: 'ai',
      words: 6,
      aiWords: 5,
      prompt: 'Draft the second paragraph.',
      model: 'gpt-6.2-sol',
      source: { session: 0, turn: 1 },
    },
  ],
  words: 10,
  aiWords: 6,
  aiShare: 0.6,
  prompts: ['Draft the second paragraph.'],
}

describe('immutable document attribution projection', () => {
  it('freezes original document authorship totals and isolates auxiliary generated content', () => {
    const paragraphs = [
      'Human authored opening line.',
      'Assistant drafted paragraph with tiny edit.',
    ]
    const base = createAttributionProjection({ paragraphs, attribution: sampleAttribution })

    expect(Object.isFrozen(base)).toBe(true)
    expect(Object.isFrozen(base.units)).toBe(true)
    expect(Object.isFrozen(base.units[0])).toBe(true)
    expect(Object.isFrozen(base.prompts)).toBe(true)
    expect(Object.isFrozen(base.auxiliary)).toBe(true)
    expect(base.words).toBe(10)
    expect(base.aiWords).toBe(6)
    expect(base.aiShare).toBe(0.6)
    expect(base.auxiliary).toEqual([])

    const withSummaries = withAuxiliaryContent(base, [
      {
        id: 'summary-0',
        kind: 'summary',
        text: 'Long generated summary with many words that must never count toward document totals.',
        model: 'provider-a-model',
        unitIndex: 0,
      },
    ])
    expect(withSummaries.words).toBe(base.words)
    expect(withSummaries.aiWords).toBe(base.aiWords)
    expect(withSummaries.aiShare).toBe(base.aiShare)
    expect(withSummaries.prompts).toEqual(base.prompts)
    expect(withSummaries.units).toBe(base.units)
    expect(withSummaries.auxiliary).toHaveLength(1)
    expect(withSummaries.auxiliary[0]).toMatchObject({
      id: 'summary-0',
      kind: 'summary',
      model: 'provider-a-model',
      unitIndex: 0,
      available: true,
    })

    // Switching summary provider, appending notes, disabling generation, or clearing caches
    // leaves original document authorship totals bit-for-bit identical.
    const withMore = appendAuxiliaryContent(withSummaries, [
      { id: 'note-1', kind: 'note', available: false, unitIndex: 1 },
    ])
    const swappedProvider = withAuxiliaryContent(withMore, [
      {
        id: 'summary-0',
        kind: 'summary',
        text: 'Different summary from another provider.',
        model: 'provider-b-model',
        unitIndex: 0,
      },
    ])
    const cacheCleared = withAuxiliaryContent(swappedProvider, [])

    for (const variant of [withMore, swappedProvider, cacheCleared]) {
      expect(variant.words).toBe(10)
      expect(variant.aiWords).toBe(6)
      expect(variant.aiShare).toBe(0.6)
      expect(variant.prompts).toEqual(['Draft the second paragraph.'])
      expect(variant.units).toBe(base.units)
    }
    expect(cacheCleared.auxiliary).toEqual([])
  })

  it('rejects mismatched paragraph counts, out-of-bounds unitIndex, and missing metadata when requireMetadata is set', () => {
    expect(() =>
      createAttributionProjection({ paragraphs: ['Only one.'], attribution: sampleAttribution }),
    ).toThrow(/does not match document unit count/)

    const base = createAttributionProjection({
      paragraphs: ['One.', 'Two.'],
      attribution: sampleAttribution,
    })
    expect(() =>
      withAuxiliaryContent(base, [{ id: 'bad', kind: 'summary', text: 'x', unitIndex: 5 }]),
    ).toThrow(RangeError)

    expect(() =>
      createAttributionProjection({
        paragraphs: ['One.', 'Two.'],
        attribution: {
          ...sampleAttribution,
          paragraphs: [
            sampleAttribution.paragraphs[0]!,
            { index: 1, origin: 'ai', words: 6, aiWords: 6, prompt: 'Write it.' },
          ],
        },
        requireMetadata: true,
      }),
    ).toThrow(/missing model/)
  })

  it('trims string metadata and rejects whitespace-only required metadata', () => {
    // Whitespace-only prompt fails requireMetadata.
    expect(() =>
      createAttributionProjection({
        paragraphs: ['One.', 'Two.'],
        attribution: {
          ...sampleAttribution,
          paragraphs: [
            sampleAttribution.paragraphs[0]!,
            { index: 1, origin: 'ai', words: 6, aiWords: 6, prompt: '   \t  ', model: 'gpt-6.2' },
          ],
        },
        requireMetadata: true,
      }),
    ).toThrow(/missing prompt/)

    // Whitespace-only model fails requireMetadata.
    expect(() =>
      createAttributionProjection({
        paragraphs: ['One.', 'Two.'],
        attribution: {
          ...sampleAttribution,
          paragraphs: [
            sampleAttribution.paragraphs[0]!,
            { index: 1, origin: 'ai', words: 6, aiWords: 6, prompt: 'Write it.', model: ' \n ' },
          ],
        },
        requireMetadata: true,
      }),
    ).toThrow(/missing model/)

    // Valid metadata with leading/trailing whitespace is trimmed and blank prompts are dropped.
    const trimmed = createAttributionProjection({
      paragraphs: ['One.', 'Two.'],
      attribution: {
        ...sampleAttribution,
        paragraphs: [
          sampleAttribution.paragraphs[0]!,
          {
            index: 1,
            origin: 'ai',
            words: 6,
            aiWords: 5,
            prompt: '  Draft the second paragraph.  ',
            model: '  gpt-6.2-sol  ',
            source: { session: 0, turn: 1 },
          },
        ],
        prompts: ['  Draft the second paragraph.  ', '   '],
      },
      requireMetadata: true,
      auxiliary: [
        {
          id: '  sum-1  ',
          kind: '  summary  ',
          text: '  Trimmed summary.  ',
          model: '  model-a  ',
          prompt: '  Summarize section.  ',
          unitIndex: 0,
        },
        {
          id: 'blank-aux',
          kind: 'summary',
          text: '   ',
          model: '  ',
          prompt: ' \t ',
        },
      ],
    })

    expect(trimmed.units[1]).toMatchObject({
      origin: 'ai',
      prompt: 'Draft the second paragraph.',
      model: 'gpt-6.2-sol',
    })
    expect(trimmed.prompts).toEqual(['Draft the second paragraph.'])
    expect(trimmed.auxiliary[0]).toEqual({
      id: 'sum-1',
      kind: 'summary',
      text: 'Trimmed summary.',
      model: 'model-a',
      prompt: 'Summarize section.',
      unitIndex: 0,
      available: true,
    })
    expect(trimmed.auxiliary[1]).toEqual({
      id: 'blank-aux',
      kind: 'summary',
      available: false,
    })

    // Whitespace-only auxiliary id or kind is rejected.
    expect(() => withAuxiliaryContent(trimmed, [{ id: '   ', kind: 'summary' }])).toThrow(
      /non-empty id/,
    )
    expect(() => withAuxiliaryContent(trimmed, [{ id: 'ok', kind: ' \t ' }])).toThrow(
      /non-empty kind/,
    )
  })

  it('defensively clones and deep-freezes JSON-restored mutable projections in withAuxiliaryContent and appendAuxiliaryContent', () => {
    const base = createAttributionProjection({
      paragraphs: ['Human line.', 'AI drafted line.'],
      attribution: sampleAttribution,
      auxiliary: [{ id: 'initial', kind: 'summary', text: 'Initial summary.', unitIndex: 0 }],
    })

    // Simulate loading a projection from JSON storage (unfrozen plain objects & arrays).
    const restored = JSON.parse(JSON.stringify(base)) as {
      units: Array<{
        index: number
        text: string
        origin: 'human' | 'ai'
        words: number
        aiWords: number
        prompt?: string
        model?: string
        source?: { session: number; turn: number }
      }>
      words: number
      aiWords: number
      aiShare: number
      prompts: string[]
      auxiliary: Array<{
        id: string
        kind: string
        text?: string
        model?: string
        prompt?: string
        unitIndex?: number
        available: boolean
      }>
    }

    const mutableAux = {
      id: 'new-sum',
      kind: 'summary',
      text: 'Fresh summary.',
      model: 'model-x',
      unitIndex: 1,
    }

    const updated = withAuxiliaryContent(restored as never, [mutableAux])
    const appended = appendAuxiliaryContent(restored as never, [mutableAux])

    // Mutate every nested structure on the caller's restored object and auxiliary input.
    restored.units.push({ index: 2, text: 'Injected', origin: 'human', words: 1, aiWords: 0 })
    restored.units[1]!.model = 'tampered-model'
    restored.units[1]!.source!.turn = 999
    restored.prompts.push('tampered-prompt')
    restored.auxiliary[0]!.text = 'tampered-aux'
    mutableAux.text = 'tampered-input-aux'

    for (const proj of [updated, appended]) {
      expect(Object.isFrozen(proj)).toBe(true)
      expect(Object.isFrozen(proj.units)).toBe(true)
      expect(Object.isFrozen(proj.units[0])).toBe(true)
      expect(Object.isFrozen(proj.units[1])).toBe(true)
      expect(proj.units[1]?.origin === 'ai' && Object.isFrozen(proj.units[1].source)).toBe(true)
      expect(Object.isFrozen(proj.prompts)).toBe(true)
      expect(Object.isFrozen(proj.auxiliary)).toBe(true)
      expect(Object.isFrozen(proj.auxiliary[0])).toBe(true)

      expect(proj.units).toHaveLength(2)
      expect(proj.units[1]).toMatchObject({
        origin: 'ai',
        model: 'gpt-6.2-sol',
        source: { session: 0, turn: 1 },
      })
      expect(proj.prompts).toEqual(['Draft the second paragraph.'])
    }

    expect(updated.auxiliary).toHaveLength(1)
    expect(updated.auxiliary[0]?.text).toBe('Fresh summary.')
    expect(appended.auxiliary).toHaveLength(2)
    expect(appended.auxiliary[0]?.text).toBe('Initial summary.')
    expect(appended.auxiliary[1]?.text).toBe('Fresh summary.')
  })

  it('tracks multiple authoring model identities strictly over original units while isolating auxiliary summary models', () => {
    const multiModelAttribution: Attribution = {
      paragraphs: [
        { index: 0, origin: 'human', words: 5, aiWords: 0 },
        {
          index: 1,
          origin: 'ai',
          words: 8,
          aiWords: 7,
          prompt: 'Draft the architecture overview.',
          model: 'claude-sonnet-4',
          source: { session: 0, turn: 1 },
        },
        {
          index: 2,
          origin: 'ai',
          words: 7,
          aiWords: 6,
          prompt: 'Explain the cache invalidation step.',
          model: 'gpt-5.2',
          source: { session: 1, turn: 1 },
        },
        {
          index: 3,
          origin: 'ai',
          words: 5,
          aiWords: 5,
          prompt: 'Draft the architecture overview.',
          model: 'claude-sonnet-4',
          source: { session: 0, turn: 3 },
        },
      ],
      words: 25,
      aiWords: 20,
      aiShare: 0.8,
      prompts: ['Draft the architecture overview.', 'Explain the cache invalidation step.'],
    }

    const base = createAttributionProjection({
      paragraphs: [
        'Human authored opening sentence here.',
        'Architecture overview drafted cleanly by the first model.',
        'Cache invalidation rules written by the second model.',
        'Closing follow-up from first model.',
      ],
      attribution: multiModelAttribution,
      requireMetadata: true,
    })

    expect(collectAuthorshipModels(base)).toEqual(['claude-sonnet-4', 'gpt-5.2'])

    // Adding auxiliary summaries generated by a third model MUST NOT alter authorship totals or authorship models.
    const withAux = withAuxiliaryContent(base, [
      {
        id: 'sec-0-summary',
        kind: 'summary',
        text: 'A generated summary produced by a separate summarization model.',
        model: 'deepseek-chat',
        prompt: 'section-tldr-v1',
        unitIndex: 0,
      },
      {
        id: 'sec-1-summary',
        kind: 'summary',
        text: 'Another generated summary covering architecture and cache invalidation.',
        model: 'gemini-2.5-flash',
        prompt: 'section-tldr-v1',
        unitIndex: 1,
      },
    ])

    expect(withAux.words).toBe(25)
    expect(withAux.aiWords).toBe(20)
    expect(withAux.aiShare).toBe(0.8)
    expect(withAux.prompts).toEqual([
      'Draft the architecture overview.',
      'Explain the cache invalidation step.',
    ])
    expect(withAux.units).toBe(base.units)
    expect(collectAuthorshipModels(withAux)).toEqual(['claude-sonnet-4', 'gpt-5.2'])
    expect(withAux.auxiliary.map((a) => a.model)).toEqual(['deepseek-chat', 'gemini-2.5-flash'])

    // Duplicate auxiliary IDs are rejected loudly.
    expect(() =>
      withAuxiliaryContent(base, [
        { id: 'dup-id', kind: 'summary', text: 'First.' },
        { id: ' dup-id ', kind: 'note', text: 'Second.' },
      ]),
    ).toThrow(/Duplicate auxiliary provenance item id "dup-id"/)
    expect(() =>
      appendAuxiliaryContent(withAux, [{ id: 'sec-0-summary', kind: 'summary', text: 'Dup.' }]),
    ).toThrow(/Duplicate auxiliary provenance item id "sec-0-summary"/)
  })

  it('publishes three-row return-type mapping in src/index.ts and verifies raw key absence and stable totals across human, AI, and auxiliary units', () => {
    const indexSrc = readFileSync(join(__dirname, '..', 'index.ts'), 'utf8')
    const indexDoc = indexSrc.slice(0, indexSrc.indexOf('*/'))

    expect(indexSrc).not.toContain('\u2014')
    expect(indexDoc).toContain('### Return-Type Mapping')
    expect(indexDoc).toContain('no `.text`')
    expect(indexDoc).toContain('DocumentAttributionProjection')
    expect(indexDoc).toContain('PublishedProvenance')
    expect(indexDoc).toContain('no `.spans`')
    expect(indexDoc).toContain('no `.units`')
    // Single worked example without overlapping duplicate @example blocks.
    expect([...indexDoc.matchAll(/@example\b/g)]).toHaveLength(1)

    const stubProvider: TextProvenanceProvider = {
      attribute: ({ paragraphs }) => ({
        paragraphs: paragraphs.map((text, index) => {
          const words = text.trim().split(/\s+/).filter(Boolean).length
          if (index === 1) {
            return {
              index,
              origin: 'ai' as const,
              words,
              aiWords: words,
              prompt: 'Draft the failover paragraph.',
              model: 'author-model-v2',
              source: { session: 0, turn: 1 },
            }
          }
          return { index, origin: 'human' as const, words, aiWords: 0 }
        }),
        words: paragraphs.reduce((sum, p) => sum + p.trim().split(/\s+/).filter(Boolean).length, 0),
        aiWords: paragraphs[1]!.trim().split(/\s+/).filter(Boolean).length,
        aiShare:
          paragraphs[1]!.trim().split(/\s+/).filter(Boolean).length /
          paragraphs.reduce((sum, p) => sum + p.trim().split(/\s+/).filter(Boolean).length, 0),
        prompts: ['Draft the failover paragraph.'],
      }),
    }
    setProvider(stubProvider)

    const sourceBlocks = [
      'Human authored introduction paragraph.',
      'Assistant drafted replication failover paragraph with six words.',
    ]
    const raw = attributeText({ paragraphs: sourceBlocks, sessions: [] })
    const projection = createAttributionProjection({
      paragraphs: sourceBlocks,
      attribution: raw,
      auxiliary: [
        {
          id: 'sum-failover',
          kind: 'summary',
          sectionId: 'failover',
          contentHash: 'hash-1',
          text: 'Summary generated by a separate model.',
          model: 'summary-only-model',
          unitIndex: 1,
        },
      ],
    })
    const published = createPublishedProvenance({
      paragraphs: sourceBlocks,
      attribution: raw,
      auxiliary: [
        {
          id: 'sum-failover',
          kind: 'summary',
          sectionId: 'failover',
          contentHash: 'hash-1',
          text: 'Summary generated by a separate model.',
          model: 'summary-only-model',
          unitIndex: 1,
        },
      ],
    })
    const view = projectPublishedProvenance(published)

    // Raw Attribution.paragraphs[i] carries index only (no .text, no .spans, no .units).
    expect('text' in raw.paragraphs[0]!).toBe(false)
    expect('text' in raw.paragraphs[1]!).toBe(false)
    expect('spans' in raw).toBe(false)
    expect('units' in raw).toBe(false)
    expect(sourceBlocks[raw.paragraphs[0]!.index]).toBe(sourceBlocks[0])
    expect(sourceBlocks[raw.paragraphs[1]!.index]).toBe(sourceBlocks[1])

    // DocumentAttributionProjection exposes units (not spans) and keeps source internally.
    expect('spans' in projection).toBe(false)
    expect('paragraphs' in projection).toBe(false)
    expect(projection.units.map((u) => u.text)).toEqual(sourceBlocks)
    expect(projection.units[1]).toMatchObject({
      origin: 'ai',
      model: 'author-model-v2',
      source: { session: 0, turn: 1 },
    })

    // PublishedProvenance exposes spans (not units/paragraphs), omits source, and isolates auxiliary.
    expect('units' in published).toBe(false)
    expect('paragraphs' in published).toBe(false)
    expect('source' in published.spans[1]!).toBe(false)
    expect(published.spans.map((s) => s.text)).toEqual(sourceBlocks)
    expect(published.words).toBe(raw.words)
    expect(published.aiWords).toBe(raw.aiWords)
    expect(published.aiShare).toBe(raw.aiShare)
    expect(published.models).toEqual(['author-model-v2'])
    expect(collectAuthorshipModels(projection)).toEqual(['author-model-v2'])
    expect(view.auxiliarySpans).toHaveLength(1)
    expect(view.auxiliarySpans[0]).toMatchObject({
      id: 'sum-failover',
      sectionId: 'failover',
      contentHash: 'hash-1',
      model: 'summary-only-model',
    })
  })
})
