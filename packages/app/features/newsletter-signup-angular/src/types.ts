/**
 * Types of `@molecule/app-newsletter-signup-angular` — the Angular counterpart
 * of `@molecule/app-newsletter-signup-react`, same props and DOM.
 *
 * @module
 */

import type { TemplateRef } from '@angular/core'

/**
 * Props accepted by {@link NewsletterSignup} — the same props
 * `@molecule/app-newsletter-signup-react` accepts. Node props (`title`,
 * `description`, `buttonLabel`, `successContent`) are `TemplateRef`s (or plain
 * strings) in Angular.
 */
export interface NewsletterSignupProps {
  /** Called with the email on submit. Return a Promise to block double-submit. */
  onSubscribe?: (email: string) => void | Promise<void>
  /** Optional title above the form. */
  title?: TemplateRef<unknown> | string | null
  /** Optional supporting copy under the title. */
  description?: TemplateRef<unknown> | string | null
  /** Placeholder for the email input. */
  placeholder?: string
  /** Submit-button label. */
  buttonLabel?: TemplateRef<unknown> | string | null
  /** Rendered after successful subscription. */
  successContent?: TemplateRef<unknown> | string | null
  /** Layout — `'inline'` default (input + button on one row) or `'stacked'`. */
  layout?: 'inline' | 'stacked'
  /** Additional fields or custom content rendered inside the form. */
  children?: TemplateRef<unknown> | string | null
  /** Extra classes. */
  className?: string
}

/** Props for {@link NewsletterSignupTitle}. */
export interface NewsletterSignupTitleProps {
  /** Form heading text or projected content. */
  children?: TemplateRef<unknown> | string | null
  /** Extra classes on the heading. */
  className?: string
  /** Optional `data-mol-id` attribute. */
  dataMolId?: string
}

/** Props for {@link NewsletterSignupDescription}. */
export interface NewsletterSignupDescriptionProps {
  /** Supporting copy displayed beneath the heading. */
  children?: TemplateRef<unknown> | string | null
  /** Extra classes on the paragraph. */
  className?: string
  /** Optional `data-mol-id` attribute. */
  dataMolId?: string
}

/** Props for {@link NewsletterSignupError}. */
export interface NewsletterSignupErrorProps {
  /** Error message content. */
  children?: TemplateRef<unknown> | string | null
  /** Extra classes on the error paragraph. */
  className?: string
  /** Optional `data-mol-id` attribute. */
  dataMolId?: string
}

/** Props for {@link NewsletterSignupSuccess}. */
export interface NewsletterSignupSuccessProps {
  /** Success state content shown after subscription. */
  children?: TemplateRef<unknown> | string | null
  /** Extra classes on the success container. */
  className?: string
  /** Optional `data-mol-id` attribute. */
  dataMolId?: string
}
