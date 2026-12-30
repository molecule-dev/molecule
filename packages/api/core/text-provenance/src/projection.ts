/**
 * Immutable document attribution projection keeping original document
 * authorship totals strictly isolated from auxiliary generated content
 * (such as summaries, margin notes, or callouts).
 *
 * @module
 */

import { getProvider } from './provider.js'
import type {
  Attribution,
  AuxiliaryProvenanceInput,
  AuxiliaryProvenanceItem,
  CreateAttributionProjectionInput,
  DocumentAttributionProjection,
  DocumentAttributionUnit,
} from './types.js'

/**
 * Validates and deeply freezes auxiliary generated items without touching
 * document authorship units or totals.
 *
 * @param items - Optional auxiliary generated items.
 * @param unitCount - Number of original document units for `unitIndex` bounds checking.
 * @returns Frozen array of validated {@link AuxiliaryProvenanceItem} entries.
 */
function freezeAuxiliaryItems(
  items: readonly AuxiliaryProvenanceInput[] | undefined,
  unitCount: number,
): readonly AuxiliaryProvenanceItem[] {
  if (!items || items.length === 0) return Object.freeze([])
  const frozen = items.map((item): AuxiliaryProvenanceItem => {
    const id = item.id.trim()
    const kind = item.kind.trim()
    if (!id) throw new Error('Auxiliary provenance item requires a non-empty id')
    if (!kind) throw new Error(`Auxiliary provenance item "${id}" requires a non-empty kind`)
    if (item.unitIndex !== undefined) {
      if (!Number.isInteger(item.unitIndex) || item.unitIndex < 0 || item.unitIndex >= unitCount) {
        throw new RangeError(
          `Auxiliary provenance item "${id}" unitIndex ${String(item.unitIndex)} is out of bounds for ${unitCount} document unit(s)`,
        )
      }
    }
    const text = item.text !== undefined && item.text.length > 0 ? item.text : undefined
    const model = item.model?.trim() || undefined
    const prompt = item.prompt !== undefined && item.prompt.length > 0 ? item.prompt : undefined
    const available = item.available ?? Boolean(text)
    return Object.freeze({
      id,
      kind,
      ...(text !== undefined ? { text } : {}),
      ...(model !== undefined ? { model } : {}),
      ...(prompt !== undefined ? { prompt } : {}),
      ...(item.unitIndex !== undefined ? { unitIndex: item.unitIndex } : {}),
      available,
    })
  })
  return Object.freeze(frozen)
}

/**
 * Derive an immutable {@link DocumentAttributionProjection} once from the
 * original document text units and optional auxiliary generated content.
 *
 * Auxiliary generated items (such as section summaries or margin notes) are
 * stored under `projection.auxiliary` and never enter `units`, `words`,
 * `aiWords`, `aiShare`, or `prompts`.
 *
 * @param input - Original text units, sessions or precomputed attribution, and optional auxiliary items.
 * @returns Deeply frozen {@link DocumentAttributionProjection}.
 */
export function createAttributionProjection(
  input: CreateAttributionProjectionInput,
): DocumentAttributionProjection {
  const attribution: Attribution =
    input.attribution ??
    (input.provider ?? getProvider()).attribute({
      paragraphs: input.paragraphs,
      sessions: input.sessions ?? [],
      options: input.options,
    })

  if (attribution.paragraphs.length !== input.paragraphs.length) {
    throw new Error(
      `Attribution paragraph count (${attribution.paragraphs.length}) does not match document unit count (${input.paragraphs.length})`,
    )
  }

  const units: DocumentAttributionUnit[] = attribution.paragraphs.map((p, idx) => {
    if (p.index !== idx) {
      throw new Error(
        `Attribution paragraph index mismatch at position ${idx}: received index ${p.index}`,
      )
    }
    const text = input.paragraphs[idx]!
    if (p.origin === 'ai') {
      if (input.requireMetadata && (!p.prompt || !p.model)) {
        throw new Error(
          `Unresolved AI provenance for unit ${idx}: missing ${!p.prompt ? 'prompt' : 'model'}`,
        )
      }
      const source = p.source
        ? Object.freeze({ session: p.source.session, turn: p.source.turn })
        : undefined
      return Object.freeze({
        index: idx,
        text,
        origin: 'ai' as const,
        words: p.words,
        aiWords: p.aiWords,
        ...(p.prompt !== undefined ? { prompt: p.prompt } : {}),
        ...(p.model !== undefined ? { model: p.model } : {}),
        ...(source !== undefined ? { source } : {}),
      })
    }
    return Object.freeze({
      index: idx,
      text,
      origin: 'human' as const,
      words: p.words,
      aiWords: p.aiWords,
    })
  })

  const frozenUnits = Object.freeze(units)
  const frozenPrompts = Object.freeze([...attribution.prompts])
  const frozenAuxiliary = freezeAuxiliaryItems(input.auxiliary, frozenUnits.length)

  return Object.freeze({
    units: frozenUnits,
    words: attribution.words,
    aiWords: attribution.aiWords,
    aiShare: attribution.aiShare,
    prompts: frozenPrompts,
    auxiliary: frozenAuxiliary,
  })
}

/**
 * Return a new frozen {@link DocumentAttributionProjection} with `auxiliary`
 * replaced while preserving the exact original document authorship totals
 * (`units`, `words`, `aiWords`, `aiShare`, and `prompts`) unchanged.
 *
 * @param projection - Existing projection derived from the original document.
 * @param auxiliary - Replacement auxiliary items (pass `[]` to clear auxiliary content).
 * @returns New deeply frozen projection with identical original authorship totals.
 */
export function withAuxiliaryContent(
  projection: DocumentAttributionProjection,
  auxiliary: readonly AuxiliaryProvenanceInput[],
): DocumentAttributionProjection {
  return Object.freeze({
    units: projection.units,
    words: projection.words,
    aiWords: projection.aiWords,
    aiShare: projection.aiShare,
    prompts: projection.prompts,
    auxiliary: freezeAuxiliaryItems(auxiliary, projection.units.length),
  })
}

/**
 * Return a new frozen {@link DocumentAttributionProjection} with additional
 * auxiliary items appended while preserving original document authorship totals.
 *
 * @param projection - Existing projection derived from the original document.
 * @param items - Additional auxiliary items to append.
 * @returns New deeply frozen projection with identical original authorship totals.
 */
export function appendAuxiliaryContent(
  projection: DocumentAttributionProjection,
  items: readonly AuxiliaryProvenanceInput[],
): DocumentAttributionProjection {
  const combined: AuxiliaryProvenanceInput[] = [
    ...projection.auxiliary.map((item) => ({
      id: item.id,
      kind: item.kind,
      ...(item.text !== undefined ? { text: item.text } : {}),
      ...(item.model !== undefined ? { model: item.model } : {}),
      ...(item.prompt !== undefined ? { prompt: item.prompt } : {}),
      ...(item.unitIndex !== undefined ? { unitIndex: item.unitIndex } : {}),
      available: item.available,
    })),
    ...items,
  ]
  return withAuxiliaryContent(projection, combined)
}
