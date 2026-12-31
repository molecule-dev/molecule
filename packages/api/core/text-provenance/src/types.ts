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
  /** Stable identifier (for example a section id or note id). */
  readonly id: string
  /** Caller-defined kind (for example `'summary'`, `'note'`, `'callout'`). */
  readonly kind: string
  /** Generated text, when available. */
  readonly text?: string
  /** Model id that produced this auxiliary item, when known. */
  readonly model?: string
  /** Optional prompt or instruction behind this auxiliary item. */
  readonly prompt?: string
  /** Optional anchor index into `units` that this auxiliary item relates to. */
  readonly unitIndex?: number
  /** Whether the auxiliary content was available (`true` when `text` is present). */
  readonly available: boolean
}

/** Input shape for attaching an auxiliary generated item to a projection. */
export interface AuxiliaryProvenanceInput {
  id: string
  kind: string
  text?: string
  model?: string
  prompt?: string
  unitIndex?: number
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
   * When `true`, throw if any AI-attributed original unit lacks a non-empty
   * `prompt` or `model`.
   */
  requireMetadata?: boolean
  /** Optional auxiliary generated items kept strictly separate from document totals. */
  auxiliary?: readonly AuxiliaryProvenanceInput[]
}
