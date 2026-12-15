/**
 * Types of `@molecule/app-flashcard-card-vue` — the Vue counterpart of
 * `@molecule/app-flashcard-card-react`, same props and DOM.
 *
 * @module
 */

import type { VNodeChild } from 'vue'

/**
 * SM-2-compatible grade values the caller uses to schedule the next review.
 * Same union as React's `SrsGrade`.
 */
export type SrsGrade = 'again' | 'hard' | 'good' | 'easy'

/** Props accepted by the {@link FlashcardCard} component (React's names). */
export interface FlashcardCardProps {
  /**
   * Front content (prompt). Passed as a prop or as the same-named slot —
   * both work. Optional when composing via `children`.
   */
  front?: VNodeChild
  /**
   * Back content (answer). Passed as a prop or as the same-named slot —
   * both work. Optional when composing via `children`.
   */
  back?: VNodeChild
  /** Called when the user grades the card after revealing the answer. */
  onGrade?: (grade: SrsGrade) => void
  /** Optional progress / position. Passed as a prop or as the same-named slot. */
  progress?: VNodeChild
  /** Initially show the answer. Defaults to `false`. */
  defaultRevealed?: boolean
  /** Custom composable content rendered inside the card stack. */
  children?: VNodeChild
  /** Extra classes. */
  className?: string
}

/** Props accepted by {@link FlashcardCardProgress}. */
export interface FlashcardCardProgressProps {
  /** Progress content (e.g. "Card 3 of 20"). */
  children?: VNodeChild
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props accepted by {@link FlashcardCardBody}. */
export interface FlashcardCardBodyProps {
  /** Card face content (prompt or answer). */
  children?: VNodeChild
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props accepted by {@link FlashcardCardActions}. */
export interface FlashcardCardActionsProps {
  /** Action controls (e.g. reveal or grade buttons). */
  children?: VNodeChild
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}
