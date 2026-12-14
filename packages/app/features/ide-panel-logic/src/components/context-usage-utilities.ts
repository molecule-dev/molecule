/**
 * Context-usage helpers shared by every framework's chat panel: the labels of
 * the usage breakdown (the `Request composition` table) and the merge of
 * usage samples that feeds the token history chart.
 *
 * The context-usage categories come from `@molecule/app-ai-chat`'s
 * {@link ContextCategoryId} union. Their display names used to live in the
 * React component as an English table looked up as a runtime-built
 * `ide.chat.context.category.<id>` default — invisible to the i18n gate, so a
 * category with no key in the locale bond silently rendered English for every
 * non-English user. Here each category is one literal `t()` call, chosen by a
 * switch exhaustive over the union, so a category added to `app-ai-chat`
 * fails to compile until it has a label — and the gate can verify every key
 * the call can produce exists in the bond.
 *
 * @module
 */

import type {
  ContextCategory,
  ContextCategoryId,
  ContextComposition,
  ContextUsage,
} from '@molecule/app-ai-chat'
import type { TranslateFunction } from '@molecule/app-i18n'

/**
 * The localized name of one context-usage category (the
 * `ide.chat.context.category.<id>` keys), through the CALLER's translate
 * function so a framework port and a live locale switch both get their own
 * text. One literal `t()` call per {@link ContextCategoryId}, chosen by a
 * switch exhaustive over the union: a new category in `app-ai-chat` fails to
 * compile until it has a case here.
 *
 * @param t - The caller's translate function (React passes `useTranslation()`'s `t`).
 * @param id - The category id.
 * @returns The localized category name.
 */
export function contextCategoryLabel(t: TranslateFunction, id: ContextCategoryId): string {
  switch (id) {
    case 'system':
      return t('ide.chat.context.category.system', undefined, {
        defaultValue: 'System instructions',
      })
    case 'summary':
      return t('ide.chat.context.category.summary', undefined, {
        defaultValue: 'Previous summary',
      })
    case 'toolDefinitions':
      return t('ide.chat.context.category.toolDefinitions', undefined, {
        defaultValue: 'Tool definitions',
      })
    case 'serverTools':
      return t('ide.chat.context.category.serverTools', undefined, {
        defaultValue: 'Provider tools',
      })
    case 'userText':
      return t('ide.chat.context.category.userText', undefined, {
        defaultValue: 'User messages',
      })
    case 'assistantText':
      return t('ide.chat.context.category.assistantText', undefined, {
        defaultValue: 'Assistant messages',
      })
    case 'reasoning':
      return t('ide.chat.context.category.reasoning', undefined, { defaultValue: 'Reasoning' })
    case 'toolCalls':
      return t('ide.chat.context.category.toolCalls', undefined, {
        defaultValue: 'Tool arguments',
      })
    case 'toolResults':
      return t('ide.chat.context.category.toolResults', undefined, {
        defaultValue: 'Tool results',
      })
    case 'images':
      return t('ide.chat.context.category.images', undefined, { defaultValue: 'Images' })
    case 'attachments':
      return t('ide.chat.context.category.attachments', undefined, {
        defaultValue: 'Attachments',
      })
    case 'structuralOverhead':
      return t('ide.chat.context.category.structuralOverhead', undefined, {
        defaultValue: 'Request structure',
      })
  }
}

/**
 * A distinct, theme-safe swatch color for one context-usage category so the
 * stacked composition bar and table rows share a single palette across every
 * framework port. Exhaustive over {@link ContextCategoryId}.
 *
 * @param id - The category id.
 * @returns A CSS hex color string.
 */
export function contextCategoryColor(id: ContextCategoryId): string {
  switch (id) {
    case 'toolResults':
      return '#4b8bf5'
    case 'toolCalls':
      return '#7c6cf6'
    case 'assistantText':
      return '#34b37e'
    case 'userText':
      return '#2ca6c9'
    case 'reasoning':
      return '#d9822b'
    case 'system':
      return '#8b949e'
    case 'toolDefinitions':
      return '#a77ce6'
    case 'serverTools':
      return '#5c7cfa'
    case 'summary':
      return '#2bb6a8'
    case 'images':
      return '#e06c9f'
    case 'attachments':
      return '#d69e2e'
    case 'structuralOverhead':
      return '#6e7681'
  }
}

/**
 * The measurable composition categories, sorted largest estimated token share
 * first so the most expensive sources sit at the top of the table and lead the
 * stacked breakdown bar.
 *
 * @param composition - The usage sample's composition payload.
 * @returns Non-empty categories ordered by descending `estimatedTokens`.
 */
export function sortedCompositionCategories(
  composition: ContextComposition | null | undefined,
): ContextCategory[] {
  if (!composition) return []
  return [...composition.categories]
    .filter((category) => category.bytes > 0 || category.unknownItems > 0)
    .sort((a, b) => (b.estimatedTokens ?? 0) - (a.estimatedTokens ?? 0))
}

/**
 * Semantic tone for the remaining AI allowance meter: green while healthy,
 * amber at or under 25% remaining, red at or under 10% remaining.
 *
 * @param remaining - Remaining allowance percent (`0–100`), or `null`.
 * @returns `'success' | 'warning' | 'error'`.
 */
export function allowanceRemainingTone(remaining: number | null): 'success' | 'warning' | 'error' {
  if (remaining == null) return 'success'
  if (remaining <= 10) return 'error'
  if (remaining <= 25) return 'warning'
  return 'success'
}

/**
 * Deterministic SVG geometry for the "Context over time" chart shared by every
 * framework port (`viewBox="0 0 320 96"`).
 */
export interface ContextHistoryChart {
  /** Number of plotted requests. */
  count: number
  /** Upper Y-axis token bound (at least the active limit). */
  maxTokens: number
  /** Timestamp (ms) of the earliest sample, or `0` when absent. */
  start: number
  /** Timestamp (ms) of the latest sample, or `0` when absent. */
  end: number
  /** Y coordinate of the dashed target/limit line. */
  targetY: string
  /** Space-separated `x,y` coordinates for the `<polyline>`. */
  points: string
  /** Closed polygon coordinates (`firstX,88 ... lastX,88`) for the translucent area fill. */
  areaPoints: string
  /** X coordinate of the latest sample's endpoint dot. */
  lastX: string
  /** Y coordinate of the latest sample's endpoint dot. */
  lastY: string
}

/**
 * Computes the deterministic SVG geometry for the context history chart across
 * a merged sequence of usage samples.
 *
 * @param samples - Merged usage samples, oldest first.
 * @param limit - Active context limit (compaction target or context window).
 * @returns Chart geometry, or `null` when fewer than 2 samples exist.
 */
export function buildContextHistoryChart(
  samples: readonly ContextUsage[],
  limit: number,
): ContextHistoryChart | null {
  if (samples.length <= 1) return null
  const maxTokens = Math.max(limit, ...samples.map((sample) => sample.inputTokens), 1)
  const start = Date.parse(samples[0]?.at ?? '') || 0
  const end = Date.parse(samples.at(-1)?.at ?? '') || start
  const coords = samples.map((sample, i) => {
    const x =
      end > start
        ? 8 + 304 * ((Date.parse(sample.at ?? '') - start) / (end - start))
        : 8 + 304 * (i / Math.max(1, samples.length - 1))
    const y = 88 - (80 * sample.inputTokens) / maxTokens
    return { x, y }
  })
  const points = coords.map((pt) => `${pt.x},${pt.y}`).join(' ')
  const first = coords[0]!
  const last = coords[coords.length - 1]!
  return {
    count: samples.length,
    maxTokens,
    start,
    end,
    targetY: `${88 - (80 * limit) / maxTokens}`,
    points,
    areaPoints: `${first.x},88 ${points} ${last.x},88`,
    lastX: `${last.x}`,
    lastY: `${last.y}`,
  }
}

/** The most samples {@link mergeContextHistory} keeps: the first one and the newest 127. */
const CONTEXT_HISTORY_LIMIT = 128

/**
 * Merges usage samples into a conversation's history without counting one
 * request twice. Samples are keyed by `requestId` (or `at` when a sample has
 * no request id; a sample with neither is dropped). A later sample for the same
 * request replaces the earlier one, so a request's final usage replaces its
 * pre-dispatch estimate, except that an estimate never replaces usage the
 * provider reported (`composition.actualInputTokens`): a slow history response
 * can arrive after the final usage it predates. The result is sorted by `at`
 * and bounded to 128 samples, keeping the first so the chart's origin survives a
 * long conversation.
 *
 * @param history - The samples already held.
 * @param incoming - The samples that just arrived.
 * @returns The merged samples, oldest first.
 *
 * @example
 * ```ts
 * setContextHistory((previous) => mergeContextHistory(previous, [effect.usage]))
 * ```
 */
export function mergeContextHistory(
  history: ContextUsage[],
  incoming: ContextUsage[],
): ContextUsage[] {
  const samples = new Map<string, ContextUsage>()
  for (const usage of [...history, ...incoming]) {
    if (!usage.requestId && !usage.at) continue
    const key = usage.requestId ?? usage.at ?? ''
    const previous = samples.get(key)
    if (
      previous?.composition?.actualInputTokens != null &&
      usage.composition?.actualInputTokens == null
    )
      continue
    samples.set(key, usage)
  }
  const result = [...samples.values()].sort((a, b) => (a.at ?? '').localeCompare(b.at ?? ''))
  return result.length > CONTEXT_HISTORY_LIMIT
    ? [result[0], ...result.slice(-(CONTEXT_HISTORY_LIMIT - 1))]
    : result
}
