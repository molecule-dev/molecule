import type { JSX, ReactNode } from 'react'
import { useId, useState } from 'react'

import { useTranslation } from '@molecule/app-react'
import { getClassMap } from '@molecule/app-ui'
import { Button, Modal } from '@molecule/app-ui-react'
import { Box, Text } from '@molecule/app-ui-react/elements'

/** A single step in an onboarding flow, with a title, body, and optional media. */
export interface OnboardingStep {
  id: string
  title: ReactNode
  body: ReactNode
  /** Optional media / illustration. */
  media?: ReactNode
}

/** Props for {@link OnboardingModal}. */
export interface OnboardingModalProps {
  /** Whether the modal is open. */
  open: boolean
  /** Called when closing (skip / X / completion). */
  onClose: () => void
  /** Onboarding steps. */
  steps: OnboardingStep[]
  /** Called when the user clicks "Done" on the last step. */
  onComplete?: () => void
  /** Show "Skip" link in the footer. Defaults to true. */
  allowSkip?: boolean
  /** Initial step index (uncontrolled). */
  defaultStep?: number
  /** Optional composable children rendered inside the modal body. */
  children?: ReactNode
  /** Extra classes merged onto the modal content container. */
  className?: string
}

/**
 * Multi-step onboarding overlay — title + body + media, with prev/next
 * navigation and an optional Skip link. Tracks its own step state.
 * @param props - Component props (see {@link OnboardingModalProps}).
 */
export function OnboardingModal({
  open,
  onClose,
  steps,
  onComplete,
  allowSkip = true,
  defaultStep = 0,
  children,
  className,
}: OnboardingModalProps): JSX.Element | null {
  const cm = getClassMap()
  const { t } = useTranslation()
  // Names the dialog after the current step's title (the h2's id, handed to
  // `Modal` as `aria-labelledby`): `role="dialog"` with no accessible name is
  // an axe `aria-dialog-name` violation, and the name must follow the step.
  const titleId = useId()
  const [step, setStep] = useState(defaultStep)
  const total = steps.length
  if (total === 0) return null
  const current = steps[Math.max(0, Math.min(step, total - 1))]
  const isLast = step >= total - 1

  /** Advance to the next step, or complete and close if on the last step. */
  function next(): void {
    if (isLast) {
      onComplete?.()
      onClose()
    } else setStep((s) => s + 1)
  }

  return (
    <Modal open={open} onClose={onClose} aria-labelledby={titleId}>
      <Box as="div" className={cm.cn(cm.stack(4), className)}>
        {current.media && (
          <Box as="div" className={cm.flex({ align: 'center', justify: 'center' })}>
            {current.media}
          </Box>
        )}
        <Text as="h2" id={titleId} className={cm.cn(cm.textSize('xl'), cm.fontWeight('bold'))}>
          {current.title}
        </Text>
        <Box as="div" className={cm.textSize('sm')}>
          {current.body}
        </Box>
        {children}
        <Box as="footer" className={cm.flex({ align: 'center', justify: 'between', gap: 'sm' })}>
          <Box as="div" className={cm.flex({ align: 'center', gap: 'xs' })}>
            {steps.map((s, i) => (
              <Box
                as="span"
                key={s.id}
                aria-hidden
                style={{ width: 6, height: 6 }}
                webStyle={{
                  borderRadius: '50%',
                  background: i === step ? 'currentColor' : 'rgba(0,0,0,0.2)',
                }}
              />
            ))}
          </Box>
          <Box as="div" className={cm.flex({ align: 'center', gap: 'sm' })}>
            {allowSkip && !isLast && (
              <Button variant="ghost" size="sm" onClick={onClose}>
                {t('onboarding.skip', {}, { defaultValue: 'Skip' })}
              </Button>
            )}
            {step > 0 && (
              <Button variant="ghost" size="sm" onClick={() => setStep((s) => s - 1)}>
                {t('onboarding.back', {}, { defaultValue: 'Back' })}
              </Button>
            )}
            <Button variant="solid" color="primary" onClick={next}>
              {isLast
                ? t('onboarding.done', {}, { defaultValue: 'Get started' })
                : t('onboarding.next', {}, { defaultValue: 'Next' })}
            </Button>
          </Box>
        </Box>
      </Box>
    </Modal>
  )
}
