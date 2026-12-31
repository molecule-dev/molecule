/**
 * Immutable document attribution projection and stable public DTO serializer
 * keeping original document authorship totals strictly isolated from auxiliary
 * generated content (such as summaries, margin notes, or callouts).
 *
 * @module
 */

import { getProvider, hasProvider } from './provider.js'
import type {
  Attribution,
  AuxiliaryProvenanceInput,
  AuxiliaryProvenanceItem,
  CreateAttributionProjectionInput,
  CreatePublishedProvenanceInput,
  DocumentAttributionProjection,
  DocumentAttributionUnit,
  ProvenancePublicationDiagnostic,
  ProvenancePublicationMode,
  PublishedAuxiliaryItem,
  PublishedAuxiliarySpan,
  PublishedProvenance,
  PublishedProvenanceSpan,
  PublishedProvenanceView,
  SerializeAttributionProjectionOptions,
  StrictPublishedProvenance,
  StrictPublishedProvenanceSpan,
} from './types.js'

const PLACEHOLDER_MODEL_VALUES = new Set([
  'unknown',
  'unknown model',
  'unspecified',
  'unidentified',
  'none',
  'null',
  'undefined',
  'n/a',
  'na',
  '-',
])

/**
 * Error thrown by {@link serializeAttributionProjection} or
 * {@link createPublishedProvenance} in `'strict'` publication mode when one or
 * more AI-attributed original units have missing or placeholder metadata (or an
 * auxiliary item is marked available without text).
 */
export class ProvenancePublicationError extends Error {
  /** Structured diagnostics describing every validation failure encountered. */
  readonly diagnostics: readonly ProvenancePublicationDiagnostic[]

  /**
   * Creates a publication error holding frozen diagnostic records.
   *
   * @param diagnostics - One or more validation diagnostics.
   */
  constructor(diagnostics: readonly ProvenancePublicationDiagnostic[]) {
    const frozen = Object.freeze(
      diagnostics.map((d) =>
        Object.freeze({
          ...(d.unitIndex !== undefined ? { unitIndex: d.unitIndex } : {}),
          ...(d.auxiliaryId !== undefined ? { auxiliaryId: d.auxiliaryId } : {}),
          ...(d.missing ? { missing: Object.freeze([...d.missing]) } : {}),
          ...(d.model !== undefined ? { model: d.model } : {}),
          message: d.message,
        }),
      ),
    )
    const detail = frozen.map((d) => d.message).join('; ')
    super(
      `Unresolved provenance metadata in strict publication mode: ${detail}. ` +
        `Provide complete prompt and model metadata or pass { mode: 'lenient' } to serialize without throwing.`,
    )
    this.name = 'ProvenancePublicationError'
    this.diagnostics = frozen
  }
}

/**
 * Counts words in a document unit using Unicode NFKC normalization, unwrapping
 * markdown link/image labels, stripping bare URLs, and matching letter/digit
 * tokens (matching `@molecule/api-text-provenance-overlap`).
 *
 * @param text - Plain text or markdown unit.
 * @returns Non-negative word count.
 */
function countDocumentWords(text: string): number {
  const plain = text
    .normalize('NFKC')
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/https?:\/\/\S+/g, ' ')
  return plain.toLowerCase().match(/[\p{L}\p{N}]+/gu)?.length ?? 0
}

/**
 * Builds accurate 100% human attribution for a document with zero sessions so
 * empty-session documents always report their real word counts (never `0`).
 *
 * @param paragraphs - Original document text units in page order.
 * @returns Human-only {@link Attribution} with real word counts.
 */
function buildHumanOnlyAttribution(paragraphs: readonly string[]): Attribution {
  const attributed = paragraphs.map((text, index) => ({
    index,
    origin: 'human' as const,
    words: countDocumentWords(text),
    aiWords: 0,
  }))
  const words = attributed.reduce((sum, item) => sum + item.words, 0)
  return {
    paragraphs: attributed,
    words,
    aiWords: 0,
    aiShare: 0,
    prompts: [],
  }
}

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
 * Returns `true` when `model` is absent, blank, or a placeholder token such as
 * `'unknown'` or `'n/a'`.
 *
 * @param model - Optional model identifier.
 * @returns `true` if the model identity is unresolved.
 */
function isUnresolvedModelMetadata(model: string | undefined): boolean {
  const trimmed = normalizeOptionalMetadata(model)
  if (!trimmed) return true
  return PLACEHOLDER_MODEL_VALUES.has(trimmed.toLowerCase())
}

/**
 * Resolves a unit's accurate word count, falling back to `countDocumentWords`
 * whenever a non-empty prose unit erroneously reports `0` or non-finite words.
 *
 * @param reportedWords - Word count supplied by the attribution provider or projection.
 * @param text - Unit text.
 * @returns Accurate non-negative integer word count.
 */
function resolveAccurateUnitWords(reportedWords: unknown, text: string): number {
  if (typeof reportedWords === 'number' && Number.isFinite(reportedWords) && reportedWords > 0) {
    return Math.floor(reportedWords)
  }
  return countDocumentWords(text)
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
    const sectionId = normalizeOptionalMetadata(item.sectionId)
    const contentHash = normalizeOptionalMetadata(item.contentHash)
    const text = normalizeOptionalMetadata(item.text)
    const model = normalizeOptionalMetadata(item.model)
    const prompt = normalizeOptionalMetadata(item.prompt)
    const reason = normalizeOptionalMetadata(item.reason)
    const available = item.available ?? Boolean(text)
    return Object.freeze({
      id,
      kind,
      ...(sectionId !== undefined ? { sectionId } : {}),
      ...(contentHash !== undefined ? { contentHash } : {}),
      ...(text !== undefined ? { text } : {}),
      ...(model !== undefined ? { model } : {}),
      ...(prompt !== undefined ? { prompt } : {}),
      ...(item.unitIndex !== undefined ? { unitIndex: item.unitIndex } : {}),
      ...(reason !== undefined ? { reason } : {}),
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
 * `aiWords`, `aiShare`, or `prompts`. When `sessions` is empty (`[]` or
 * omitted), every unit is marked `'human'` with accurate real word counts
 * (never `0` for non-empty prose), even when no attribution provider is bonded.
 *
 * @param input - Original text units, sessions or precomputed attribution, and optional auxiliary items.
 * @returns Deeply frozen {@link DocumentAttributionProjection}.
 */
export function createAttributionProjection(
  input: CreateAttributionProjectionInput,
): DocumentAttributionProjection {
  let attribution: Attribution
  if (input.attribution) {
    attribution = input.attribution
  } else if (input.provider) {
    attribution = input.provider.attribute({
      paragraphs: input.paragraphs,
      sessions: input.sessions ?? [],
      options: input.options,
    })
  } else if (hasProvider()) {
    attribution = getProvider().attribute({
      paragraphs: input.paragraphs,
      sessions: input.sessions ?? [],
      options: input.options,
    })
  } else if (!input.sessions || input.sessions.length === 0) {
    attribution = buildHumanOnlyAttribution(input.paragraphs)
  } else {
    attribution = getProvider().attribute({
      paragraphs: input.paragraphs,
      sessions: input.sessions,
      options: input.options,
    })
  }

  if (attribution.paragraphs.length !== input.paragraphs.length) {
    throw new Error(
      `Attribution paragraph count (${attribution.paragraphs.length}) does not match document unit count (${input.paragraphs.length})`,
    )
  }

  let repairedWords = false
  const units: DocumentAttributionUnit[] = attribution.paragraphs.map((p, idx) => {
    if (p.index !== idx) {
      throw new Error(
        `Attribution paragraph index mismatch at position ${idx}: received index ${p.index}`,
      )
    }
    const text = input.paragraphs[idx]!
    const unitWords = resolveAccurateUnitWords(p.words, text)
    if (unitWords !== p.words) repairedWords = true

    if (p.origin === 'ai') {
      const prompt = normalizeOptionalMetadata(p.prompt)
      const model = normalizeOptionalMetadata(p.model)
      if (input.requireMetadata && (!prompt || isUnresolvedModelMetadata(model))) {
        const missing = !prompt
          ? 'prompt'
          : model
            ? `model (received placeholder "${model}")`
            : 'model'
        throw new Error(`Unresolved AI provenance for unit ${idx}: missing ${missing}`)
      }
      const source = p.source
        ? Object.freeze({ session: p.source.session, turn: p.source.turn })
        : undefined
      return Object.freeze({
        index: idx,
        text,
        origin: 'ai' as const,
        words: unitWords,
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
      words: unitWords,
      aiWords: p.aiWords,
    })
  })

  const sumWords = units.reduce((sum, unit) => sum + unit.words, 0)
  const sumAiWords = units
    .filter((unit) => unit.origin === 'ai')
    .reduce((sum, unit) => sum + unit.words, 0)
  const expectedShare = sumWords > 0 ? sumAiWords / sumWords : 0
  const needsTotalFix =
    repairedWords ||
    !Number.isFinite(attribution.words) ||
    !Number.isFinite(attribution.aiWords) ||
    !Number.isFinite(attribution.aiShare) ||
    attribution.words !== sumWords ||
    attribution.aiWords !== sumAiWords ||
    Math.abs(attribution.aiShare - expectedShare) > 1e-12
  const words = needsTotalFix ? sumWords : attribution.words
  const aiWords = needsTotalFix ? sumAiWords : attribution.aiWords
  const aiShare = needsTotalFix ? expectedShare : attribution.aiShare

  const derivedPrompts: string[] = []
  const seenDerivedPrompts = new Set<string>()
  for (const unit of units) {
    if (unit.origin !== 'ai') continue
    const prompt = normalizeOptionalMetadata(unit.prompt)
    if (prompt !== undefined && !seenDerivedPrompts.has(prompt)) {
      seenDerivedPrompts.add(prompt)
      derivedPrompts.push(prompt)
    }
  }

  const frozenUnits = Object.freeze(units)
  const frozenPrompts = Object.freeze(derivedPrompts)
  const frozenAuxiliary = freezeAuxiliaryItems(input.auxiliary, frozenUnits.length)

  return Object.freeze({
    units: frozenUnits,
    words,
    aiWords,
    aiShare,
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
      ...(item.sectionId !== undefined ? { sectionId: item.sectionId } : {}),
      ...(item.contentHash !== undefined ? { contentHash: item.contentHash } : {}),
      ...(item.text !== undefined ? { text: item.text } : {}),
      ...(item.model !== undefined ? { model: item.model } : {}),
      ...(item.prompt !== undefined ? { prompt: item.prompt } : {}),
      ...(item.unitIndex !== undefined ? { unitIndex: item.unitIndex } : {}),
      ...(item.reason !== undefined ? { reason: item.reason } : {}),
      available: item.available,
    })),
    ...items,
  ]
  return withAuxiliaryContent(projection, combined)
}

/**
 * Returns the distinct valid model identities that authored original AI units
 * in first-appearance order, strictly excluding placeholder values (such as
 * `'unknown'`) and models from `auxiliary` generated items.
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
    if (model && !isUnresolvedModelMetadata(model) && !seen.has(model)) {
      seen.add(model)
      models.push(model)
    }
  }
  return Object.freeze(models)
}

/**
 * Resolves the effective publication mode (`'strict'` or `'lenient'`), throwing
 * if both `mode` and `strict` are specified with conflicting values.
 *
 * @param options - Optional serializer options.
 * @returns Effective {@link ProvenancePublicationMode}.
 */
function resolvePublicationMode(
  options: SerializeAttributionProjectionOptions | undefined,
): ProvenancePublicationMode {
  if (options?.mode !== undefined && options?.strict !== undefined) {
    const modeIsStrict = options.mode === 'strict'
    if (modeIsStrict !== options.strict) {
      throw new RangeError(
        `Conflicting serializeAttributionProjection options: mode="${options.mode}" disagrees with strict=${String(options.strict)}`,
      )
    }
  }
  if (options?.mode !== undefined) return options.mode
  if (options?.strict !== undefined) return options.strict ? 'strict' : 'lenient'
  return 'strict'
}

/**
 * Normalizes and validates auxiliary items for public DTO publication in
 * strict or lenient mode.
 *
 * @param items - Auxiliary items to serialize.
 * @param spanCount - Original document span count for `unitIndex` bounds checks.
 * @param isStrict - Whether contradictory `available: true` items without text throw.
 * @param diagnostics - Mutable diagnostics collector for strict mode.
 * @returns Frozen array of public {@link PublishedAuxiliaryItem} records.
 */
function serializeAuxiliaryItems(
  items: readonly AuxiliaryProvenanceInput[] | undefined,
  spanCount: number,
  isStrict: boolean,
  diagnostics: ProvenancePublicationDiagnostic[],
): readonly PublishedAuxiliaryItem[] {
  const normalizedAuxiliary = freezeAuxiliaryItems(items, spanCount)
  const publishedAuxiliary: PublishedAuxiliaryItem[] = []

  for (const item of normalizedAuxiliary) {
    const base = {
      id: item.id,
      kind: item.kind,
      ...(item.sectionId !== undefined ? { sectionId: item.sectionId } : {}),
      ...(item.contentHash !== undefined ? { contentHash: item.contentHash } : {}),
      ...(item.unitIndex !== undefined ? { unitIndex: item.unitIndex } : {}),
    }

    if (item.available) {
      if (!item.text) {
        if (isStrict) {
          diagnostics.push({
            auxiliaryId: item.id,
            message: `auxiliary item "${item.id}" is marked available without text`,
          })
          continue
        }
        publishedAuxiliary.push(
          Object.freeze({
            ...base,
            available: false as const,
            ...(item.reason !== undefined ? { reason: item.reason } : {}),
          }),
        )
        continue
      }

      const auxModel = isUnresolvedModelMetadata(item.model) ? undefined : item.model
      publishedAuxiliary.push(
        Object.freeze({
          ...base,
          available: true as const,
          text: item.text,
          ...(auxModel !== undefined ? { model: auxModel } : {}),
          ...(item.prompt !== undefined ? { prompt: item.prompt } : {}),
        }),
      )
      continue
    }

    publishedAuxiliary.push(
      Object.freeze({
        ...base,
        available: false as const,
        ...(item.reason !== undefined ? { reason: item.reason } : {}),
      }),
    )
  }

  return Object.freeze(publishedAuxiliary)
}

/**
 * Serializes a {@link DocumentAttributionProjection} into a stable, deeply
 * frozen public {@link PublishedProvenance} DTO safe to write as JSON.
 *
 * Enforces every publication boundary guarantee:
 * - Separates original authored `spans` from `auxiliary` generated content
 *   (auxiliary spans never enter `spans`, `models`, `prompts`, or word counts).
 * - Preserves accurate original `words`, `aiWords`, and `aiShare` (even when
 *   `sessions` was empty, never reporting `0` for non-empty prose).
 * - Derives top-level `models` and `prompts` strictly from original AI units in
 *   first-appearance order (deduplicating repeated prompts while keeping each
 *   span's own `prompt` and `model`).
 * - Preserves distinct `sectionId` (logical anchor) and `contentHash` (cache or
 *   content identity) on auxiliary items.
 * - Defaults to `'strict'` mode, rejecting unresolved AI metadata (missing
 *   `prompt`, missing `model`, or placeholder model values like `'unknown'`)
 *   with a {@link ProvenancePublicationError} instead of silently downgrading
 *   the unit to `'human'` or stamping `'unknown'`. Pass `{ mode: 'lenient' }`
 *   to keep unresolved AI units as `origin: 'ai'` with unresolved fields omitted.
 * - Emits only explicit public DTO fields, never leaking internal `source`
 *   session/turn indices or extra projection properties via object spread.
 *
 * @param projection - Projection derived from the original document.
 * @param options - Strict (default) or lenient serialization mode.
 * @returns Deeply frozen public provenance DTO.
 */
export function serializeAttributionProjection(
  projection: DocumentAttributionProjection,
  options?: { mode?: 'strict'; strict?: true },
): StrictPublishedProvenance
export function serializeAttributionProjection(
  projection: DocumentAttributionProjection,
  options: { mode: 'lenient'; strict?: false } | { mode?: undefined; strict: false },
): PublishedProvenance
export function serializeAttributionProjection(
  projection: DocumentAttributionProjection,
  options?: SerializeAttributionProjectionOptions,
): PublishedProvenance
export function serializeAttributionProjection(
  projection: DocumentAttributionProjection,
  options?: SerializeAttributionProjectionOptions,
): PublishedProvenance {
  const mode = resolvePublicationMode(options)
  const isStrict = mode === 'strict'

  if (!projection || !Array.isArray(projection.units)) {
    throw new Error('Attribution projection requires a units array')
  }

  const diagnostics: ProvenancePublicationDiagnostic[] = []
  const spans: PublishedProvenanceSpan[] = []
  const models: string[] = []
  const seenModels = new Set<string>()
  const prompts: string[] = []
  const seenPrompts = new Set<string>()

  let totalWords = 0
  let totalAiWords = 0

  for (let idx = 0; idx < projection.units.length; idx++) {
    const unit = projection.units[idx]
    if (!unit || typeof unit.text !== 'string') {
      throw new Error(`Invalid attribution unit at position ${idx}`)
    }
    if (unit.origin !== 'human' && unit.origin !== 'ai') {
      throw new Error(
        `Invalid attribution unit origin at position ${idx}: ${JSON.stringify(unit.origin)}`,
      )
    }
    const unitIndex =
      typeof unit.index === 'number' && Number.isInteger(unit.index) && unit.index >= 0
        ? unit.index
        : idx
    const words = resolveAccurateUnitWords(unit.words, unit.text)
    const rawAiWords =
      typeof unit.aiWords === 'number' && Number.isFinite(unit.aiWords) && unit.aiWords > 0
        ? Math.min(words, Math.floor(unit.aiWords))
        : 0

    totalWords += words

    if (unit.origin === 'human') {
      spans.push(
        Object.freeze({
          index: unitIndex,
          text: unit.text,
          origin: 'human' as const,
          words,
          aiWords: rawAiWords,
        }),
      )
      continue
    }

    totalAiWords += words

    const prompt = normalizeOptionalMetadata(unit.prompt)
    const rawModel = normalizeOptionalMetadata(unit.model)
    const model = isUnresolvedModelMetadata(rawModel) ? undefined : rawModel

    if (isStrict && (!prompt || !model)) {
      const missing: Array<'prompt' | 'model'> = []
      const parts: string[] = []
      if (!prompt) {
        missing.push('prompt')
        parts.push('missing prompt')
      }
      if (!model) {
        missing.push('model')
        parts.push(rawModel ? `unresolved placeholder model "${rawModel}"` : 'missing model')
      }
      diagnostics.push({
        unitIndex,
        missing,
        ...(rawModel && !model ? { model: rawModel } : {}),
        message: `unit ${unitIndex} has ${parts.join(' and ')}`,
      })
      continue
    }

    if (model && !seenModels.has(model)) {
      seenModels.add(model)
      models.push(model)
    }
    if (prompt && !seenPrompts.has(prompt)) {
      seenPrompts.add(prompt)
      prompts.push(prompt)
    }

    const aiSpan: PublishedProvenanceSpan | StrictPublishedProvenanceSpan = Object.freeze({
      index: unitIndex,
      text: unit.text,
      origin: 'ai' as const,
      words,
      aiWords: rawAiWords,
      ...(prompt !== undefined ? { prompt } : {}),
      ...(model !== undefined ? { model } : {}),
    })
    spans.push(aiSpan)
  }

  const publishedAuxiliary = serializeAuxiliaryItems(
    projection.auxiliary,
    projection.units.length,
    isStrict,
    diagnostics,
  )

  if (isStrict && diagnostics.length > 0) {
    throw new ProvenancePublicationError(diagnostics)
  }

  const aiShare = totalWords > 0 ? totalAiWords / totalWords : 0

  return Object.freeze({
    version: 1 as const,
    words: totalWords,
    aiWords: totalAiWords,
    aiShare,
    models: Object.freeze(models),
    prompts: Object.freeze(prompts),
    spans: Object.freeze(spans),
    auxiliary: publishedAuxiliary,
  })
}

/**
 * Returns a new deeply frozen {@link PublishedProvenance} DTO with `auxiliary`
 * replaced while keeping original document `words`, `aiWords`, `aiShare`,
 * `models`, `prompts`, and `spans` strictly isolated and unchanged.
 *
 * @param provenance - Existing public provenance DTO derived from original document units.
 * @param auxiliary - Replacement auxiliary generated items (pass `[]` to clear).
 * @param options - Optional strict (default) or lenient validation mode for auxiliary items.
 * @returns New deeply frozen public provenance DTO with identical original authorship fields.
 */
export function withPublishedAuxiliary<
  TSpan extends PublishedProvenanceSpan = PublishedProvenanceSpan,
>(
  provenance: PublishedProvenance<TSpan>,
  auxiliary: readonly AuxiliaryProvenanceInput[],
  options?: SerializeAttributionProjectionOptions,
): PublishedProvenance<TSpan> {
  if (!provenance || !Array.isArray(provenance.spans)) {
    throw new Error('Published provenance requires a spans array')
  }
  const mode = resolvePublicationMode(options)
  const isStrict = mode === 'strict'
  const diagnostics: ProvenancePublicationDiagnostic[] = []
  const publishedAuxiliary = serializeAuxiliaryItems(
    auxiliary,
    provenance.spans.length,
    isStrict,
    diagnostics,
  )
  if (isStrict && diagnostics.length > 0) {
    throw new ProvenancePublicationError(diagnostics)
  }

  const frozenSpans = Object.isFrozen(provenance.spans)
    ? provenance.spans
    : Object.freeze(
        provenance.spans.map((span) => (Object.isFrozen(span) ? span : Object.freeze({ ...span }))),
      )
  const frozenModels = Object.isFrozen(provenance.models)
    ? provenance.models
    : Object.freeze([...provenance.models])
  const frozenPrompts = Object.isFrozen(provenance.prompts)
    ? provenance.prompts
    : Object.freeze([...provenance.prompts])

  return Object.freeze({
    version: 1 as const,
    words: provenance.words,
    aiWords: provenance.aiWords,
    aiShare: provenance.aiShare,
    models: frozenModels,
    prompts: frozenPrompts,
    spans: frozenSpans,
    auxiliary: publishedAuxiliary,
  })
}

/**
 * Projects available auxiliary generated items from a {@link PublishedProvenance}
 * DTO into deeply frozen {@link PublishedAuxiliarySpan} records for callers that
 * render or inspect generated auxiliary spans alongside original document spans.
 *
 * Unavailable items (`available: false`) are omitted cleanly, and original
 * `words`, `aiWords`, `aiShare`, `models`, `prompts`, and `spans` remain
 * strictly unaffected.
 *
 * @param provenance - Published provenance DTO (or an object containing `auxiliary`).
 * @returns Deeply frozen array of available auxiliary spans in declaration order.
 */
export function projectAuxiliarySpans(
  provenance: Pick<PublishedProvenance, 'auxiliary'>,
): readonly PublishedAuxiliarySpan[] {
  if (!provenance || !Array.isArray(provenance.auxiliary) || provenance.auxiliary.length === 0) {
    return Object.freeze([])
  }
  const spans: PublishedAuxiliarySpan[] = []
  for (const item of provenance.auxiliary) {
    if (!item || !item.available) continue
    const text = normalizeOptionalMetadata(item.text)
    if (!text) continue
    const model = isUnresolvedModelMetadata(item.model)
      ? undefined
      : normalizeOptionalMetadata(item.model)
    const prompt = normalizeOptionalMetadata(item.prompt)
    const sectionId = normalizeOptionalMetadata(item.sectionId)
    const contentHash = normalizeOptionalMetadata(item.contentHash)
    spans.push(
      Object.freeze({
        id: item.id,
        kind: item.kind,
        origin: 'ai' as const,
        auxiliary: true as const,
        text,
        words: countDocumentWords(text),
        ...(sectionId !== undefined ? { sectionId } : {}),
        ...(contentHash !== undefined ? { contentHash } : {}),
        ...(model !== undefined ? { model } : {}),
        ...(prompt !== undefined ? { prompt } : {}),
        ...(item.unitIndex !== undefined ? { unitIndex: item.unitIndex } : {}),
      }),
    )
  }
  return Object.freeze(spans)
}

/**
 * Projects a {@link PublishedProvenance} DTO into a deeply frozen
 * {@link PublishedProvenanceView} exposing original `spans` alongside available
 * generated `auxiliarySpans` while keeping original `words`, `aiWords`,
 * `aiShare`, `models`, `prompts`, and `spans` strictly isolated.
 *
 * @param provenance - Published provenance DTO derived from original document units.
 * @returns Deeply frozen view with `provenance`, `spans`, and `auxiliarySpans`.
 */
export function projectPublishedProvenance<
  TSpan extends PublishedProvenanceSpan = PublishedProvenanceSpan,
>(provenance: PublishedProvenance<TSpan>): PublishedProvenanceView<TSpan> {
  if (!provenance || !Array.isArray(provenance.spans)) {
    throw new Error('Published provenance requires a spans array')
  }
  const frozenSpans = Object.isFrozen(provenance.spans)
    ? provenance.spans
    : Object.freeze(
        provenance.spans.map((span) => (Object.isFrozen(span) ? span : Object.freeze({ ...span }))),
      )
  return Object.freeze({
    provenance,
    spans: frozenSpans,
    auxiliarySpans: projectAuxiliarySpans(provenance),
  })
}

/**
 * Convenience publication entry point that builds a
 * {@link DocumentAttributionProjection} over original document units and
 * serializes it immediately into a stable public {@link PublishedProvenance}
 * DTO in strict (default) or lenient mode.
 *
 * @param input - Document units, sessions or precomputed attribution, optional auxiliary items, and serialization mode.
 * @returns Deeply frozen public provenance DTO.
 */
export function createPublishedProvenance(
  input: Omit<CreateAttributionProjectionInput, 'requireMetadata'> & {
    mode?: 'strict'
    strict?: true
  },
): StrictPublishedProvenance
export function createPublishedProvenance(
  input: Omit<CreateAttributionProjectionInput, 'requireMetadata'> &
    ({ mode: 'lenient'; strict?: false } | { mode?: undefined; strict: false }),
): PublishedProvenance
export function createPublishedProvenance(
  input: CreatePublishedProvenanceInput,
): PublishedProvenance
export function createPublishedProvenance(
  input: CreatePublishedProvenanceInput,
): PublishedProvenance {
  const { mode, strict, ...projectionInput } = input
  const projection = createAttributionProjection({
    ...projectionInput,
    requireMetadata: false,
  })
  return serializeAttributionProjection(projection, {
    ...(mode !== undefined ? { mode } : {}),
    ...(strict !== undefined ? { strict } : {}),
  })
}
