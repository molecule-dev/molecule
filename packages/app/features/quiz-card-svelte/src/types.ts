/**
 * Types of `@molecule/app-quiz-card-svelte` — the Svelte counterpart of
 * `@molecule/app-quiz-card-react`, same props and DOM.
 *
 * @module
 */

import type { Snippet } from 'svelte'

/** A single selectable answer option in a quiz question. */
export interface QuizOption {
  /** The option's identifier, used for selection and as the rendered key. */
  id: string
  /** The option's label — a snippet or a plain string. */
  label: Snippet | string
}

/** Props accepted by the {@link QuizCard} component (React's names). */
export interface QuizCardProps {
  /** The question text — a snippet or a plain string (optional when composing with `children`). */
  question?: Snippet | string
  /** Answer options (optional when composing with `children`). */
  options?: QuizOption[]
  /** Id of the correct option — when provided, the component reveals correct/incorrect on submit. */
  correctId?: string
  /** Called when the user submits an answer. */
  onAnswer?: (optionId: string, correct?: boolean) => void
  /** Progress display — e.g. `2 / 10` — a snippet or a plain string. */
  progress?: Snippet | string
  /** Optional countdown / timer node above the question — a snippet or a plain string. */
  timer?: Snippet | string
  /** Explanation shown after submit — a snippet or a plain string. */
  explanation?: Snippet | string
  /** Extra classes. */
  className?: string
  /** Custom card composition or additional content rendered below the quiz body. */
  children?: Snippet | string
}

/** Props accepted by {@link QuizCardHeader}. */
export interface QuizCardHeaderProps {
  /** Content of the header row. */
  children?: Snippet | string
  /** Extra classes on the header row. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props accepted by {@link QuizCardProgress}. */
export interface QuizCardProgressProps {
  /** Content of the progress display. */
  children?: Snippet | string
  /** Extra classes on the progress display. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props accepted by {@link QuizCardQuestion}. */
export interface QuizCardQuestionProps {
  /** Content of the question heading. */
  children?: Snippet | string
  /** Extra classes on the question heading. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props accepted by {@link QuizCardOptions}. */
export interface QuizCardOptionsProps {
  /** Option elements inside the options container. */
  children?: Snippet | string
  /** Extra classes on the options container. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props accepted by {@link QuizCardExplanation}. */
export interface QuizCardExplanationProps {
  /** Content of the explanation paragraph. */
  children?: Snippet | string
  /** Extra classes on the explanation paragraph. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props accepted by {@link QuizCardFooter}. */
export interface QuizCardFooterProps {
  /** Content of the footer row. */
  children?: Snippet | string
  /** Extra classes on the footer row. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}
