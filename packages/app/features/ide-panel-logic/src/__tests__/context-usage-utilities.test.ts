import { describe, expect, it } from 'vitest'

import type { ContextCategoryId, ContextComposition, ContextUsage } from '@molecule/app-ai-chat'

import {
  allowanceRemainingTone,
  buildContextHistoryChart,
  contextCategoryColor,
  mergeContextHistory,
  sortedCompositionCategories,
} from '../components/context-usage-utilities.js'

const composition: ContextComposition = {
  version: 1,
  basis: 'core-provider-context-json',
  percentBasis: 'estimated-known-tokens',
  categories: [],
  totalChars: 4800,
  totalBytes: 4800,
  estimatedChars: 4800,
  estimatedTokens: 1200,
  charsPerToken: 4,
  actualInputTokens: 1250,
  unknownTokenItems: 0,
  serializationFailures: 0,
}

/**
 * A usage sample.
 *
 * @param fields - The fields that differ from the default sample.
 * @returns The sample.
 */
const sample = (fields: Partial<ContextUsage>): ContextUsage => ({
  inputTokens: 1250,
  contextWindow: 200_000,
  at: '2026-11-20T00:00:00.000Z',
  composition,
  ...fields,
})

describe('mergeContextHistory', () => {
  it('replaces an estimate with the final usage of the same request', () => {
    const estimate = sample({
      requestId: 'r1',
      composition: { ...composition, actualInputTokens: null },
    })
    const final = sample({ requestId: 'r1' })
    expect(mergeContextHistory([estimate], [final])).toEqual([final])
  })

  it('keeps provider-reported usage when an estimate of the same request arrives later', () => {
    const estimate = sample({
      requestId: 'r1',
      composition: { ...composition, actualInputTokens: null },
    })
    const final = sample({ requestId: 'r1' })
    expect(mergeContextHistory([final], [estimate])).toEqual([final])
  })

  it('keys a sample without a request id by its time, and drops one with neither', () => {
    const timed = sample({ requestId: undefined, at: '2026-11-20T00:00:01.000Z' })
    const later = sample({ requestId: undefined, at: '2026-11-20T00:00:01.000Z', inputTokens: 9 })
    const neither = sample({ requestId: undefined, at: undefined })
    expect(mergeContextHistory([timed, neither], [later])).toEqual([later])
  })

  it('sorts by time and bounds the history to the first sample and the newest 127', () => {
    const samples = Array.from({ length: 150 }, (_, index) =>
      sample({ requestId: String(149 - index), at: new Date((149 - index) * 1000).toISOString() }),
    )
    const merged = mergeContextHistory(samples, [])
    expect(merged).toHaveLength(128)
    expect(merged.map((usage) => usage.requestId).slice(0, 3)).toEqual(['0', '23', '24'])
    expect(merged.at(-1)?.requestId).toBe('149')
  })
})

describe('contextCategoryColor', () => {
  it('returns a hex swatch for every context category id', () => {
    const ids: ContextCategoryId[] = [
      'system',
      'summary',
      'toolDefinitions',
      'serverTools',
      'userText',
      'assistantText',
      'reasoning',
      'toolCalls',
      'toolResults',
      'images',
      'attachments',
      'structuralOverhead',
    ]
    for (const id of ids) {
      expect(contextCategoryColor(id)).toMatch(/^#[0-9a-f]{6}$/i)
    }
  })
})

describe('sortedCompositionCategories', () => {
  it('filters empty categories and sorts largest estimated tokens first', () => {
    const sorted = sortedCompositionCategories({
      ...composition,
      categories: [
        {
          id: 'system',
          chars: 0,
          bytes: 0,
          items: 0,
          unknownItems: 0,
          estimatedTokens: 0,
          percent: 0,
          bytePercent: 0,
        },
        {
          id: 'userText',
          chars: 400,
          bytes: 400,
          items: 1,
          unknownItems: 0,
          estimatedTokens: 100,
          percent: 10,
          bytePercent: 10,
        },
        {
          id: 'toolResults',
          chars: 3600,
          bytes: 3600,
          items: 2,
          unknownItems: 0,
          estimatedTokens: 900,
          percent: 90,
          bytePercent: 90,
        },
        {
          id: 'images',
          chars: 0,
          bytes: 0,
          items: 1,
          unknownItems: 1,
          estimatedTokens: null,
          percent: null,
          bytePercent: 0,
        },
      ],
    })
    expect(sorted.map((c) => c.id)).toEqual(['toolResults', 'userText', 'images'])
    expect(sortedCompositionCategories(null)).toEqual([])
  })
})

describe('allowanceRemainingTone', () => {
  it('maps remaining allowance percentages to semantic tones', () => {
    expect(allowanceRemainingTone(null)).toBe('success')
    expect(allowanceRemainingTone(75)).toBe('success')
    expect(allowanceRemainingTone(25)).toBe('warning')
    expect(allowanceRemainingTone(11)).toBe('warning')
    expect(allowanceRemainingTone(10)).toBe('error')
    expect(allowanceRemainingTone(0)).toBe('error')
  })
})

describe('buildContextHistoryChart', () => {
  it('returns null for fewer than 2 samples and builds polyline, area, and endpoint geometry for 2+', () => {
    expect(buildContextHistoryChart([sample({ requestId: 'only' })], 10_000)).toBeNull()
    const chart = buildContextHistoryChart(
      [
        sample({ requestId: 'r1', at: '2026-11-20T00:00:00.000Z', inputTokens: 2_500 }),
        sample({ requestId: 'r2', at: '2026-11-20T00:01:00.000Z', inputTokens: 5_000 }),
      ],
      10_000,
    )
    expect(chart).not.toBeNull()
    expect(chart!.count).toBe(2)
    expect(chart!.maxTokens).toBe(10_000)
    expect(chart!.targetY).toBe('8')
    expect(chart!.points).toBe('8,68 312,48')
    expect(chart!.areaPoints).toBe('8,88 8,68 312,48 312,88')
    expect(chart!.lastX).toBe('312')
    expect(chart!.lastY).toBe('48')
  })
})
