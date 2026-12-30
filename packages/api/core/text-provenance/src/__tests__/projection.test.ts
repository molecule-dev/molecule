import { describe, expect, it } from 'vitest'

import {
  appendAuxiliaryContent,
  createAttributionProjection,
  withAuxiliaryContent,
} from '../projection.js'
import type { Attribution } from '../types.js'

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
})
