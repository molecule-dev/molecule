/**
 * Types for the Solid contact form.
 *
 * @module
 */

import type { JSX } from 'solid-js'

/** Shape of values collected by the contact form and passed to `onSubmit`. */
export interface ContactFormValues {
  name: string
  email: string
  message: string
  /** App-supplied additional fields. */
  [key: string]: string
}

/** Props accepted by the {@link ContactForm} component. */
export interface ContactFormProps {
  /** Called with the form values on submit. Return a Promise to block double-submit. */
  onSubmit?: (values: ContactFormValues) => void | Promise<void>
  /** Form heading. */
  title?: JSX.Element
  /** Optional supporting copy under the heading. */
  description?: JSX.Element
  /** Custom submit-button label. */
  submitLabel?: JSX.Element
  /** Rendered when the form successfully submits. */
  successContent?: JSX.Element
  /** Extra fields rendered above the message textarea. */
  extraFields?: JSX.Element
  /** Additional fields or custom content rendered inside the form. */
  children?: JSX.Element
  /** Extra classes. */
  className?: string
}

/** Props accepted by the {@link ContactFormHeader} component. */
export interface ContactFormHeaderProps {
  /** Header contents (e.g. title and description). */
  children?: JSX.Element
  /** Extra classes on the header element. */
  className?: string
  /** Optional `data-mol-id` attribute. */
  dataMolId?: string
}

/** Props accepted by the {@link ContactFormTitle} component. */
export interface ContactFormTitleProps {
  /** Form heading text or nodes. */
  children?: JSX.Element
  /** Extra classes on the heading. */
  className?: string
  /** Optional `data-mol-id` attribute. */
  dataMolId?: string
}

/** Props accepted by the {@link ContactFormDescription} component. */
export interface ContactFormDescriptionProps {
  /** Supporting copy displayed beneath the heading. */
  children?: JSX.Element
  /** Extra classes on the paragraph. */
  className?: string
  /** Optional `data-mol-id` attribute. */
  dataMolId?: string
}

/** Props accepted by the {@link ContactFormError} component. */
export interface ContactFormErrorProps {
  /** Error message content. */
  children?: JSX.Element
  /** Extra classes on the error paragraph. */
  className?: string
  /** Optional `data-mol-id` attribute. */
  dataMolId?: string
}

/** Props accepted by the {@link ContactFormSuccess} component. */
export interface ContactFormSuccessProps {
  /** Success state content shown after submission. */
  children?: JSX.Element
  /** Extra classes on the success container. */
  className?: string
  /** Optional `data-mol-id` attribute. */
  dataMolId?: string
}
