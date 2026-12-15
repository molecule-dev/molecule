/**
 * Types of `@molecule/app-flashcard-card-svelte` — the Svelte counterpart of
 * `@molecule/app-flashcard-card-react`, same props and DOM.
 *
 * @module
 */

import type { Snippet } from 'svelte'

/**
 * SM-2-compatible grade values the caller uses to schedule the next review.
 * Same union as React's `SrsGrade`.
 */
export type SrsGrade = 'again' | 'hard' | 'good' | 'easy'

/** Props accepted by the {@link FlashcardCard} component (React's names). */
export interface FlashcardCardProps {
  /** Front content (prompt) — a snippet or a plain string. Optional when composing via `children`. */
  front?: Snippet | string
  /** Back content (answer) — a snippet or a plain string. Optional when composing via `children`. */
  back?: Snippet | string
  /** Called when the user grades the card after revealing the answer. */
  onGrade?: (grade: SrsGrade) => void
  /** Optional progress / position — a snippet or a plain string. */
  progress?: Snippet | string
  /** Initially show the answer. Defaults to `false`. */
  defaultRevealed?: boolean
  /** Custom composable content rendered inside the card stack. */
  children?: Snippet | string
  /** Extra classes. */
  className?: string
}

/** Props accepted by {@link FlashcardCardProgress}. */
export interface FlashcardCardProgressProps {
  /** Progress content (e.g. "Card 3 of 20"). */
  children?: Snippet | string
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props accepted by {@link FlashcardCardBody}. */
export interface FlashcardCardBodyProps {
  /** Card face content (prompt or answer). */
  children?: Snippet | string
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props accepted by {@link FlashcardCardActions}. */
export interface FlashcardCardActionsProps {
  /** Action controls (e.g. reveal or grade buttons). */
  children?: Snippet | string
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}
