/**
 * Types for `@molecule/api-text-provenance`: which paragraphs of a document an
 * AI wrote, and the prompt and model behind each.
 *
 * @module
 */

import type { AgentSession } from '@molecule/api-agent-transcript'

/** Who wrote a paragraph. */
export type ParagraphOrigin = 'human' | 'ai'

/** Tuning for an attribution. */
export interface AttributionOptions {
  /**
   * The share of a paragraph's words that must come from the AI for the
   * paragraph to count as AI-written. Default 0.5.
   */
  minAiShare?: number
}

/** What to attribute: the document's paragraphs and the sessions that may have written them. */
export interface AttributionInput {
  /** The document's paragraphs as plain text, in order (headings and list items may be passed as their own blocks). */
  paragraphs: readonly string[]
  /** The agent sessions behind the document (`@molecule/api-agent-transcript`). None = all human. */
  sessions: readonly AgentSession[]
  /** Tuning. */
  options?: AttributionOptions
}

/** One paragraph's attribution. */
export interface ParagraphAttribution {
  /** The paragraph's position in the input. */
  index: number
  /** `ai` when at least `minAiShare` of its words came from the AI and not from the user. */
  origin: ParagraphOrigin
  /** How many words it has. */
  words: number
  /** How many of them came from the AI (and were not typed by the user). */
  aiWords: number
  /** For an `ai` paragraph: the user message, as typed, that the writing answered. */
  prompt?: string
  /** For an `ai` paragraph: the model that wrote it, when the session records one. */
  model?: string
  /** For an `ai` paragraph: which session (index into `sessions`) and turn (index into its `turns`) wrote it. */
  source?: { session: number; turn: number }
}

/** A document's attribution. */
export interface Attribution {
  /** One entry per input paragraph, in order. */
  paragraphs: ParagraphAttribution[]
  /** Words in the whole document. */
  words: number
  /** Words in the paragraphs attributed to the AI. */
  aiWords: number
  /** `aiWords / words` (0 for an empty document). */
  aiShare: number
  /** The distinct prompts behind the AI paragraphs, in the order they first appear in the document. */
  prompts: string[]
}

/** The contract every attribution bond implements. */
export interface TextProvenanceProvider {
  /**
   * Attribute each paragraph to the human or to the AI.
   *
   * @param input - The paragraphs, the sessions, and tuning.
   * @returns The attribution.
   */
  attribute(input: AttributionInput): Attribution
}

/**
 * One original document unit projected with its frozen authorship.
 */
export type DocumentAttributionUnit =
  | {
      readonly index: number
      readonly text: string
      readonly origin: 'human'
      readonly words: number
      readonly aiWords: number
    }
  | {
      readonly index: number
      readonly text: string
      readonly origin: 'ai'
      readonly words: number
      readonly aiWords: number
      readonly prompt?: string
      readonly model?: string
      readonly source?: Readonly<{ session: number; turn: number }>
    }

/**
 * Auxiliary generated content (such as section summaries, margin notes, or
 * metadata blurbs) recorded alongside a document without participating in
 * the document's original authorship totals (`words`, `aiWords`, `aiShare`,
 * `prompts`).
 */
export interface AuxiliaryProvenanceItem {
  /** Stable unique identifier for this auxiliary record (for example a note or summary record id). */
  readonly id: string
  /** Caller-defined kind (for example `'summary'`, `'note'`, `'callout'`). */
  readonly kind: string
  /**
   * Optional logical anchor or section identifier within the document
   * (for example a heading slug or section id), kept distinct from `contentHash`.
   */
  readonly sectionId?: string
  /**
   * Optional content or cache identity hash (for example a SHA-256 content key),
   * kept distinct from `id` and `sectionId` so joined artifacts never conflate them.
   */
  readonly contentHash?: string
  /** Generated text, when available. */
  readonly text?: string
  /** Model id that produced this auxiliary item, when known. */
  readonly model?: string
  /** Optional prompt or instruction behind this auxiliary item. */
  readonly prompt?: string
  /** Optional anchor index into `units` that this auxiliary item relates to. */
  readonly unitIndex?: number
  /** Optional machine-readable unavailability reason when `available` is `false`. */
  readonly reason?: string
  /** Whether the auxiliary content was available (`true` when `text` is present). */
  readonly available: boolean
}

/** Input shape for attaching an auxiliary generated item to a projection. */
export interface AuxiliaryProvenanceInput {
  id: string
  kind: string
  sectionId?: string
  contentHash?: string
  text?: string
  model?: string
  prompt?: string
  unitIndex?: number
  reason?: string
  available?: boolean
}

/**
 * Immutable attribution projection derived once from the original document's
 * stable text units.
 *
 * Original authorship totals (`units`, `words`, `aiWords`, `aiShare`,
 * `prompts`) and per-unit model identities are frozen at derivation time and
 * isolated from `auxiliary` generated content. Adding, replacing, or clearing
 * auxiliary items never recomputes or alters the original document's
 * authorship totals or authorship models.
 */
export interface DocumentAttributionProjection {
  /** Frozen per-unit authorship in original document order. */
  readonly units: readonly DocumentAttributionUnit[]
  /** Total words across the original document units only. */
  readonly words: number
  /** Total words in original document units classified as `origin: 'ai'`. */
  readonly aiWords: number
  /** `aiWords / words` across the original document units only (`0` when empty). */
  readonly aiShare: number
  /** Distinct prompts behind original AI-attributed units, in first-appearance order. */
  readonly prompts: readonly string[]
  /** Auxiliary generated content stored strictly outside document authorship totals. */
  readonly auxiliary: readonly AuxiliaryProvenanceItem[]
}

/** Input for {@link createAttributionProjection}. */
export interface CreateAttributionProjectionInput {
  /** Original document text units in page order. */
  paragraphs: readonly string[]
  /** Precomputed attribution for `paragraphs` (mutually optional with `sessions`). */
  attribution?: Attribution
  /** Agent sessions used to attribute `paragraphs` when `attribution` is omitted. */
  sessions?: readonly AgentSession[]
  /** Attribution tuning passed when computing attribution from `sessions`. */
  options?: AttributionOptions
  /** Optional explicit provider override instead of the bonded default. */
  provider?: TextProvenanceProvider
  /**
   * When `true`, throw if any AI-attributed original unit lacks a valid
   * non-empty `prompt` or non-placeholder `model`.
   */
  requireMetadata?: boolean
  /** Optional auxiliary generated items kept strictly separate from document totals. */
  auxiliary?: readonly AuxiliaryProvenanceInput[]
}

/** Validation mode for serializing a projection into a public provenance DTO. */
export type ProvenancePublicationMode = 'strict' | 'lenient'

/** Diagnostic reported by strict provenance serialization when metadata is unresolved. */
export interface ProvenancePublicationDiagnostic {
  /** Index of the original document unit with unresolved metadata, when applicable. */
  readonly unitIndex?: number
  /** Identifier of the auxiliary item with invalid publication state, when applicable. */
  readonly auxiliaryId?: string
  /** Missing or unresolved required metadata fields on an AI-attributed unit. */
  readonly missing?: readonly ('prompt' | 'model')[]
  /** Raw placeholder model value rejected by strict validation, when present. */
  readonly model?: string
  /** Human-readable explanation of the validation failure. */
  readonly message: string
}

/** Options for {@link serializeAttributionProjection}. */
export interface SerializeAttributionProjectionOptions {
  /**
   * Validation mode for AI-attributed original units:
   * - `'strict'` (default): throws {@link ProvenancePublicationError} with
   *   explicit diagnostics if any matched AI unit lacks a non-empty `prompt` or
   *   non-placeholder `model` (never silently downgrading it to `'human'` or
   *   stamping `'unknown'`).
   * - `'lenient'`: preserves the unit as `origin: 'ai'` while omitting
   *   unresolved `prompt`/`model` fields (still never downgrading to `'human'`
   *   or stamping `'unknown'`).
   */
  mode?: ProvenancePublicationMode
  /**
   * Boolean shorthand equivalent to `mode: strict ? 'strict' : 'lenient'`.
   * Defaults to `'strict'` when both `mode` and `strict` are omitted.
   */
  strict?: boolean
}

/**
 * One original authored span in the public provenance DTO.
 *
 * Exposes only stable public fields (never internal `source` session/turn
 * indices or arbitrary extra projection properties).
 */
export type PublishedProvenanceSpan =
  | {
      readonly index: number
      readonly text: string
      readonly origin: 'human'
      readonly words: number
      readonly aiWords: number
      readonly prompt?: never
      readonly model?: never
    }
  | {
      readonly index: number
      readonly text: string
      readonly origin: 'ai'
      readonly words: number
      readonly aiWords: number
      readonly prompt?: string
      readonly model?: string
    }

/**
 * Strict-mode original authored span where every AI span guarantees non-empty
 * `prompt` and non-placeholder `model`.
 */
export type StrictPublishedProvenanceSpan =
  | {
      readonly index: number
      readonly text: string
      readonly origin: 'human'
      readonly words: number
      readonly aiWords: number
      readonly prompt?: never
      readonly model?: never
    }
  | {
      readonly index: number
      readonly text: string
      readonly origin: 'ai'
      readonly words: number
      readonly aiWords: number
      readonly prompt: string
      readonly model: string
    }

/** Available auxiliary generated item in the public provenance DTO. */
export interface PublishedAuxiliaryItemAvailable {
  /** Stable unique identifier for this auxiliary item. */
  readonly id: string
  /** Caller-defined auxiliary kind (for example `'summary'`, `'note'`, `'callout'`). */
  readonly kind: string
  readonly available: true
  /** Auxiliary generated text. */
  readonly text: string
  /** Logical anchor or section identifier in the document, distinct from `contentHash`. */
  readonly sectionId?: string
  /** Content or cache identity hash, distinct from `id` and `sectionId`. */
  readonly contentHash?: string
  /** Model id that generated this auxiliary item, when known (excluded from primary `models`). */
  readonly model?: string
  /** Reusable prompt or prompt identifier behind this auxiliary item, when known. */
  readonly prompt?: string
  /** Optional anchor index into primary `spans`. */
  readonly unitIndex?: number
  readonly reason?: never
}

/** Unavailable auxiliary generated item in the public provenance DTO. */
export interface PublishedAuxiliaryItemUnavailable {
  /** Stable unique identifier for this auxiliary item. */
  readonly id: string
  /** Caller-defined auxiliary kind (for example `'summary'`, `'note'`, `'callout'`). */
  readonly kind: string
  readonly available: false
  /** Logical anchor or section identifier in the document, distinct from `contentHash`. */
  readonly sectionId?: string
  /** Content or cache identity hash, distinct from `id` and `sectionId`. */
  readonly contentHash?: string
  /** Optional anchor index into primary `spans`. */
  readonly unitIndex?: number
  /** Optional machine-readable reason why this auxiliary item was unavailable. */
  readonly reason?: string
  readonly text?: never
  readonly model?: never
  readonly prompt?: never
}

/** Discriminated auxiliary item in the public provenance DTO. */
export type PublishedAuxiliaryItem =
  PublishedAuxiliaryItemAvailable | PublishedAuxiliaryItemUnavailable

/**
 * Available generated auxiliary item projected as a typed span alongside
 * original document spans, strictly isolated from original `words`, `aiWords`,
 * `aiShare`, `models`, `prompts`, and `spans`.
 */
export interface PublishedAuxiliarySpan {
  /** Stable unique identifier for this auxiliary item. */
  readonly id: string
  /** Caller-defined auxiliary kind (for example `'summary'`, `'note'`, `'callout'`). */
  readonly kind: string
  /** Auxiliary items are generated content, always separated from original authored spans. */
  readonly origin: 'ai'
  /** Discriminator marking this span as auxiliary generated content. */
  readonly auxiliary: true
  /** Auxiliary generated text. */
  readonly text: string
  /** Word count of the auxiliary text only (never added to original document `words` or `aiWords`). */
  readonly words: number
  /** Logical anchor or section identifier in the document, distinct from `contentHash`. */
  readonly sectionId?: string
  /** Content or cache identity hash, distinct from `id` and `sectionId`. */
  readonly contentHash?: string
  /** Model id that generated this auxiliary item, when known (excluded from primary `models`). */
  readonly model?: string
  /** Reusable prompt or prompt identifier behind this auxiliary item, when known. */
  readonly prompt?: string
  /** Optional anchor index into primary `spans`. */
  readonly unitIndex?: number
}

/**
 * Typed view exposing both original authored `spans` and available generated
 * `auxiliarySpans` while keeping original `words`, `aiWords`, `aiShare`,
 * `models`, `prompts`, and `spans` strictly isolated from auxiliary content.
 */
export interface PublishedProvenanceView<
  TSpan extends PublishedProvenanceSpan = PublishedProvenanceSpan,
> {
  /** Frozen public provenance DTO (`{ version: 1, words, aiWords, aiShare, models, prompts, spans, auxiliary }`). */
  readonly provenance: PublishedProvenance<TSpan>
  /** Original authored document spans in page order (identical to `provenance.spans`). */
  readonly spans: readonly TSpan[]
  /** Available generated auxiliary items projected as typed spans (omits `available: false` items). */
  readonly auxiliarySpans: readonly PublishedAuxiliarySpan[]
}

/**
 * Stable, JSON-serializable public provenance DTO separating original document
 * authorship (`words`, `aiWords`, `aiShare`, `models`, `prompts`, `spans`) from
 * auxiliary generated content (`auxiliary`).
 */
export interface PublishedProvenance<
  TSpan extends PublishedProvenanceSpan = PublishedProvenanceSpan,
> {
  /** Public provenance DTO schema version. */
  readonly version: 1
  /** Total words across original document spans only. */
  readonly words: number
  /** Total words in original document spans classified as `origin: 'ai'`. */
  readonly aiWords: number
  /** `aiWords / words` across original document spans only (`0` when empty). */
  readonly aiShare: number
  /** Distinct model identities that authored original AI spans, in first-appearance order (never auxiliary models). */
  readonly models: readonly string[]
  /** Distinct prompts behind original AI spans, in first-appearance order (never auxiliary prompts). */
  readonly prompts: readonly string[]
  /** Original authored document spans in page order (never contains auxiliary content). */
  readonly spans: readonly TSpan[]
  /** Auxiliary generated items kept strictly separate from primary `spans` and `models`. */
  readonly auxiliary: readonly PublishedAuxiliaryItem[]
}

/** Strict-mode public provenance DTO where every AI span has non-empty `prompt` and `model`. */
export type StrictPublishedProvenance = PublishedProvenance<StrictPublishedProvenanceSpan>

/** Input for {@link createPublishedProvenance}. */
export interface CreatePublishedProvenanceInput
  extends
    Omit<CreateAttributionProjectionInput, 'requireMetadata'>,
    SerializeAttributionProjectionOptions {}
