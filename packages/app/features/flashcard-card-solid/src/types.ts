/**
 * Types of `@molecule/app-flashcard-card-solid` — the Solid counterpart of
 * `@molecule/app-flashcard-card-react`, same props and DOM.
 *
 * @module
 */

import type { JSX } from 'solid-js'

/**
 * SM-2-compatible grade values the caller uses to schedule the next review.
 * Same union as React's `SrsGrade`.
 */
export type SrsGrade = 'again' | 'hard' | 'good' | 'easy'

/** Props accepted by the {@link FlashcardCard} component (React's names). */
export interface FlashcardCardProps {
  /** Front content (prompt). Optional when composing via `children`. */
  front?: JSX.Element
  /** Back content (answer). Optional when composing via `children`. */
  back?: JSX.Element
  /** Called when the user grades the card after revealing the answer. */
  onGrade?: (grade: SrsGrade) => void
  /** Optional progress / position. */
  progress?: JSX.Element
  /** Initially show the answer. Defaults to `false`. */
  defaultRevealed?: boolean
  /** Custom composable content rendered inside the card stack. */
  children?: JSX.Element
  /** Extra classes. */
  className?: string
}

/** Props accepted by {@link FlashcardCardProgress}. */
export interface FlashcardCardProgressProps {
  /** Progress content (e.g. "Card 3 of 20"). */
  children?: JSX.Element
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props accepted by {@link FlashcardCardBody}. */
export interface FlashcardCardBodyProps {
  /** Card face content (prompt or answer). */
  children?: JSX.Element
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props accepted by {@link FlashcardCardActions}. */
export interface FlashcardCardActionsProps {
  /** Action controls (e.g. reveal or grade buttons). */
  children?: JSX.Element
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}
