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
 * Trims an optional string metadata value and collapses empty or whitespace-only
 * strings to `undefined`.
 *
 * @param value - Optional metadata value.
 * @returns Trimmed non-empty string, or `undefined`.
 */
function normalizeOptionalMetadata(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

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
  const seenIds = new Set<string>()
  const frozen = items.map((item): AuxiliaryProvenanceItem => {
    const id = typeof item.id === 'string' ? item.id.trim() : ''
    const kind = typeof item.kind === 'string' ? item.kind.trim() : ''
    if (!id) throw new Error('Auxiliary provenance item requires a non-empty id')
    if (seenIds.has(id)) throw new Error(`Duplicate auxiliary provenance item id "${id}"`)
    seenIds.add(id)
    if (!kind) throw new Error(`Auxiliary provenance item "${id}" requires a non-empty kind`)
    if (item.unitIndex !== undefined) {
      if (!Number.isInteger(item.unitIndex) || item.unitIndex < 0 || item.unitIndex >= unitCount) {
        throw new RangeError(
          `Auxiliary provenance item "${id}" unitIndex ${String(item.unitIndex)} is out of bounds for ${unitCount} document unit(s)`,
        )
      }
    }
    const text = normalizeOptionalMetadata(item.text)
    const model = normalizeOptionalMetadata(item.model)
    const prompt = normalizeOptionalMetadata(item.prompt)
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
 * Returns `true` when `unit` and its nested `source` object are already frozen
 * and any optional string metadata fields are already trimmed and non-empty.
 *
 * @param unit - Document attribution unit to inspect.
 * @returns `true` if `unit` can be safely reused without defensive cloning.
 */
function isDeeplyFrozenUnit(unit: DocumentAttributionUnit): boolean {
  if (!Object.isFrozen(unit)) return false
  if (unit.origin === 'ai') {
    if (unit.source !== undefined && !Object.isFrozen(unit.source)) return false
    if (
      unit.prompt !== undefined &&
      (unit.prompt.length === 0 || unit.prompt !== unit.prompt.trim())
    ) {
      return false
    }
    if (unit.model !== undefined && (unit.model.length === 0 || unit.model !== unit.model.trim())) {
      return false
    }
  }
  return true
}

/**
 * Defensively clones and deeply freezes document attribution units when the
 * incoming projection contains mutable arrays or nested objects (for example
 * after `JSON.parse()`), while preserving already-frozen canonical arrays.
 *
 * @param units - Incoming projection units.
 * @returns Deeply frozen array of normalized {@link DocumentAttributionUnit} entries.
 */
function freezeUnitsDefensively(
  units: readonly DocumentAttributionUnit[],
): readonly DocumentAttributionUnit[] {
  if (Object.isFrozen(units) && units.every(isDeeplyFrozenUnit)) {
    return units
  }
  const cloned: DocumentAttributionUnit[] = units.map((unit) => {
    if (unit.origin === 'ai') {
      const prompt = normalizeOptionalMetadata(unit.prompt)
      const model = normalizeOptionalMetadata(unit.model)
      const source = unit.source
        ? Object.freeze({ session: unit.source.session, turn: unit.source.turn })
        : undefined
      return Object.freeze({
        index: unit.index,
        text: unit.text,
        origin: 'ai' as const,
        words: unit.words,
        aiWords: unit.aiWords,
        ...(prompt !== undefined ? { prompt } : {}),
        ...(model !== undefined ? { model } : {}),
        ...(source !== undefined ? { source } : {}),
      })
    }
    return Object.freeze({
      index: unit.index,
      text: unit.text,
      origin: 'human' as const,
      words: unit.words,
      aiWords: unit.aiWords,
    })
  })
  return Object.freeze(cloned)
}

/**
 * Defensively clones, trims, and freezes prompt metadata strings when incoming
 * arrays are mutable or contain untrimmed/blank entries.
 *
 * @param prompts - Incoming prompt list.
 * @returns Frozen array of trimmed non-empty prompts.
 */
function freezePromptsDefensively(prompts: readonly string[]): readonly string[] {
  if (
    Object.isFrozen(prompts) &&
    prompts.every((p) => typeof p === 'string' && p.length > 0 && p === p.trim())
  ) {
    return prompts
  }
  const normalized: string[] = []
  for (const raw of prompts) {
    const trimmed = normalizeOptionalMetadata(raw)
    if (trimmed !== undefined) normalized.push(trimmed)
  }
  return Object.freeze(normalized)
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
      const prompt = normalizeOptionalMetadata(p.prompt)
      const model = normalizeOptionalMetadata(p.model)
      if (input.requireMetadata && (!prompt || !model)) {
        throw new Error(
          `Unresolved AI provenance for unit ${idx}: missing ${!prompt ? 'prompt' : 'model'}`,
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
        ...(prompt !== undefined ? { prompt } : {}),
        ...(model !== undefined ? { model } : {}),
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
  const frozenPrompts = freezePromptsDefensively(attribution.prompts)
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
  const frozenUnits = freezeUnitsDefensively(projection.units)
  const frozenPrompts = freezePromptsDefensively(projection.prompts)
  return Object.freeze({
    units: frozenUnits,
    words: projection.words,
    aiWords: projection.aiWords,
    aiShare: projection.aiShare,
    prompts: frozenPrompts,
    auxiliary: freezeAuxiliaryItems(auxiliary, frozenUnits.length),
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

/**
 * Returns the distinct model identities that authored original AI units in
 * first-appearance order, strictly excluding models from `auxiliary` generated
 * items (such as summaries or margin notes).
 *
 * @param projection - Document attribution projection (or an object with `units`).
 * @returns Frozen array of distinct trimmed model identities across original units.
 */
export function collectAuthorshipModels(
  projection: Pick<DocumentAttributionProjection, 'units'>,
): readonly string[] {
  const seen = new Set<string>()
  const models: string[] = []
  for (const unit of projection.units) {
    if (unit.origin !== 'ai') continue
    const model = normalizeOptionalMetadata(unit.model)
    if (model && !seen.has(model)) {
      seen.add(model)
      models.push(model)
    }
  }
  return Object.freeze(models)
}
