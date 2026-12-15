/**
 * Types of `@molecule/app-quiz-card-vue` — the Vue counterpart of
 * `@molecule/app-quiz-card-react`, same props and DOM.
 *
 * @module
 */

import type { VNodeChild } from 'vue'

/** A single selectable answer option in a quiz question. */
export interface QuizOption {
  /** The option's identifier, used for selection and as the rendered key. */
  id: string
  /** The option's label. Passed as a prop or as a same-named slot. */
  label: VNodeChild
}

/** Props accepted by the {@link QuizCard} component (React's names). */
export interface QuizCardProps {
  /** The question text. Passed as a prop or as the same-named slot (optional when composing with `children`). */
  question?: VNodeChild
  /** Answer options (optional when composing with `children`). */
  options?: QuizOption[]
  /** Id of the correct option — when provided, the component reveals correct/incorrect on submit. */
  correctId?: string
  /** Called when the user submits an answer. */
  onAnswer?: (optionId: string, correct?: boolean) => void
  /** Progress display — e.g. `2 / 10`. Passed as a prop or as the same-named slot. */
  progress?: VNodeChild
  /** Optional countdown / timer node above the question. Passed as a prop or as the same-named slot. */
  timer?: VNodeChild
  /** Explanation shown after submit. Passed as a prop or as the same-named slot. */
  explanation?: VNodeChild
  /** Extra classes. */
  className?: string
  /** Custom card composition or additional content rendered below the quiz body (the default slot). */
  children?: VNodeChild
}

/** Props accepted by {@link QuizCardHeader}. */
export interface QuizCardHeaderProps {
  /** Content of the header row (the default slot). */
  children?: VNodeChild
  /** Extra classes on the header row. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props accepted by {@link QuizCardProgress}. */
export interface QuizCardProgressProps {
  /** Content of the progress display (the default slot). */
  children?: VNodeChild
  /** Extra classes on the progress display. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props accepted by {@link QuizCardQuestion}. */
export interface QuizCardQuestionProps {
  /** Content of the question heading (the default slot). */
  children?: VNodeChild
  /** Extra classes on the question heading. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props accepted by {@link QuizCardOptions}. */
export interface QuizCardOptionsProps {
  /** Option elements inside the options container (the default slot). */
  children?: VNodeChild
  /** Extra classes on the options container. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props accepted by {@link QuizCardExplanation}. */
export interface QuizCardExplanationProps {
  /** Content of the explanation paragraph (the default slot). */
  children?: VNodeChild
  /** Extra classes on the explanation paragraph. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props accepted by {@link QuizCardFooter}. */
export interface QuizCardFooterProps {
  /** Content of the footer row (the default slot). */
  children?: VNodeChild
  /** Extra classes on the footer row. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}
