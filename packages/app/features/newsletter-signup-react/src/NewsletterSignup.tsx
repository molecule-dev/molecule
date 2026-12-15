import type { JSX, ReactNode } from 'react'
import { useState } from 'react'

import { useTranslation } from '@molecule/app-react'
import { slot } from '@molecule/app-react/render'
import { getClassMap, type KitEvent } from '@molecule/app-ui'
import { Button, Input } from '@molecule/app-ui-react'
import { Box, FormArea, Text } from '@molecule/app-ui-react/elements'

/** Props for {@link NewsletterSignup}. */
export interface NewsletterSignupProps {
  /** Called with the email on submit. Return a Promise to block double-submit. */
  onSubscribe?: (email: string) => void | Promise<void>
  /** Optional title above the form. */
  title?: ReactNode
  /** Optional supporting copy under the title. */
  description?: ReactNode
  /** Placeholder for the email input. */
  placeholder?: string
  /** Submit-button label. */
  buttonLabel?: ReactNode
  /** Rendered after successful subscription. */
  successContent?: ReactNode
  /** Layout — `'inline'` default (input + button on one row) or `'stacked'`. */
  layout?: 'inline' | 'stacked'
  /** Additional fields or custom content rendered inside the form. */
  children?: ReactNode
  /** Extra classes. */
  className?: string
}

/**
 * Email + subscribe button widget. Tracks its own submitting/error/success
 * state. Apps own the actual subscription side-effect via `onSubscribe`.
 * @param props - Component props (see {@link NewsletterSignupProps}).
 */
export function NewsletterSignup({
  onSubscribe,
  title: titleProp,
  description: descriptionProp,
  placeholder,
  buttonLabel,
  successContent,
  layout = 'inline',
  children,
  className,
}: NewsletterSignupProps): JSX.Element {
  const title = slot(titleProp)
  const description = slot(descriptionProp)
  const cm = getClassMap()
  const { t } = useTranslation()
  const [email, setEmail] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [submitted, setSubmitted] = useState(false)
  const [error, setError] = useState<string | null>(null)

  /**
   * Handles form submit: calls onSubscribe and tracks submitting/error/success state.
   * @param e
   */
  async function handle(e: KitEvent): Promise<void> {
    e.preventDefault()
    if (submitting) return
    setSubmitting(true)
    setError(null)
    try {
      await onSubscribe?.(email)
      setSubmitted(true)
      setEmail('')
    } catch (err: unknown) {
      setError(
        err instanceof Error
          ? err.message
          : t('newsletter.error.subscriptionFailed', {}, { defaultValue: 'Subscription failed' }),
      )
    } finally {
      setSubmitting(false)
    }
  }

  if (submitted && successContent !== undefined) {
    return (
      <Box as="div" className={className}>
        {successContent}
      </Box>
    )
  }

  return (
    <FormArea as="form" onSubmit={handle} className={cm.cn(cm.stack(2), className)}>
      {title && (
        <Text as="h4" className={cm.cn(cm.textSize('sm'), cm.fontWeight('semibold'))}>
          {title}
        </Text>
      )}
      {description && (
        <Text as="p" className={cm.textSize('sm')}>
          {description}
        </Text>
      )}
      <Box
        as="div"
        className={layout === 'inline' ? cm.flex({ align: 'center', gap: 'sm' }) : cm.stack(2)}
      >
        <Input
          type="email"
          value={email}
          onChange={(e) => setEmail((e.target as HTMLInputElement).value)}
          placeholder={
            placeholder ?? t('newsletter.placeholder', {}, { defaultValue: 'Your email' })
          }
          required
          aria-label={t('newsletter.label.email', {}, { defaultValue: 'Email' })}
          className={layout === 'inline' ? cm.flex1 : undefined}
        />
        <Button type="submit" variant="solid" color="primary" disabled={submitting}>
          {submitting
            ? t('newsletter.subscribing', {}, { defaultValue: 'Subscribing…' })
            : (buttonLabel ?? t('newsletter.subscribe', {}, { defaultValue: 'Subscribe' }))}
        </Button>
      </Box>
      {children}
      {error && (
        <Text as="p" className={cm.textSize('sm')}>
          {error}
        </Text>
      )}
    </FormArea>
  )
}
