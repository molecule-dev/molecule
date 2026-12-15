import type { JSX, ReactNode } from 'react'

import { getClassMap } from '@molecule/app-ui'
import { Box, Pressable } from '@molecule/app-ui-react/elements'

/** Possible visual/semantic states for a single stepper step. */
export type StepStatus = 'completed' | 'current' | 'pending' | 'error'

/** Descriptor for a single step rendered inside a Stepper. */
export interface StepperStep {
  /** Step id. */
  id: string
  /** Step label. */
  label: ReactNode
  /** Optional description. */
  description?: ReactNode
  /** Explicit status — when omitted, derived from `currentStep`. */
  status?: StepStatus
}

/** Props for the {@link Stepper} component. */
export interface StepperProps {
  /** Steps to render. */
  steps: StepperStep[]
  /** Index of the current step (0-based). */
  currentStep: number
  /** Visual variant. */
  variant?: 'dots' | 'bar' | 'cards'
  /** Layout orientation. */
  orientation?: 'horizontal' | 'vertical'
  /**
   * Optional navigation click handler. Variant-dependent: in `cards` it
   * fires only for completed steps (others render disabled); in `dots`
   * it fires for ANY step — guard inside the handler if backward-only
   * navigation is required. The `bar` variant is not clickable.
   */
  onStepClick?: (stepId: string, index: number) => void
  /** Extra classes. */
  className?: string
  /** Optional children rendered inside the stepper container. */
  children?: ReactNode
}

/**
 * Multi-step progress indicator — useful for checkout flows, onboarding
 * wizards, course module progress, etc.
 *
 * Variants:
 * - `'dots'` — small numbered circles connected by a line.
 * - `'bar'` — horizontal filled bar with step labels above.
 * - `'cards'` — each step is a card with title + description.
 * @param props - Component props (see {@link StepperProps}).
 */
export function Stepper({
  steps,
  currentStep,
  variant = 'dots',
  orientation = 'horizontal',
  onStepClick,
  className,
  children,
}: StepperProps): JSX.Element {
  const cm = getClassMap()
  /**
   * Derives the display status for step at index `i`.
   * @param i
   * @param explicit
   */
  function statusOf(i: number, explicit?: StepStatus): StepStatus {
    if (explicit) return explicit
    if (i < currentStep) return 'completed'
    if (i === currentStep) return 'current'
    return 'pending'
  }

  if (variant === 'bar') {
    const pct = steps.length === 1 ? 100 : (currentStep / (steps.length - 1)) * 100
    return (
      <Box as="div" className={cm.cn(cm.stack(2), className)}>
        <Box as="div" className={cm.cn(cm.progress(), cm.progressHeight('sm'))}>
          <Box
            as="div"
            className={cm.cn(cm.progressBar(), cm.progressColor('primary'))}
            style={{ width: `${pct}%` }}
          />
        </Box>
        <Box as="div" className={cm.flex({ justify: 'between' })}>
          {steps.map((s, i) => (
            <Box
              as="span"
              key={s.id}
              className={cm.cn(
                cm.textSize('xs'),
                i === currentStep ? cm.fontWeight('semibold') : cm.fontWeight('medium'),
              )}
            >
              {s.label}
            </Box>
          ))}
        </Box>
        {children}
      </Box>
    )
  }

  if (variant === 'cards') {
    return (
      <Box
        as="div"
        className={cm.cn(
          orientation === 'vertical' ? cm.stack(2) : cm.flex({ align: 'stretch', gap: 'sm' }),
          className,
        )}
      >
        {steps.map((s, i) => {
          const st = statusOf(i, s.status)
          return (
            <Pressable
              as="button"
              key={s.id}
              type="button"
              data-mol-id={`stepper-step-${s.id}`}
              onClick={st === 'completed' && onStepClick ? () => onStepClick(s.id, i) : undefined}
              aria-current={st === 'current' ? 'step' : undefined}
              // Doc contract: in `cards` only completed steps are clickable,
              // every other step renders disabled.
              disabled={!onStepClick || st !== 'completed'}
              className={cm.cn(cm.flex1, cm.sp('p', 3), cm.stack(1 as const))}
            >
              <Box as="span" className={cm.cn(cm.textSize('xs'), cm.fontWeight('semibold'))}>
                {i + 1}. {s.label}
              </Box>
              {s.description && (
                <Box as="span" className={cm.textSize('xs')}>
                  {s.description}
                </Box>
              )}
            </Pressable>
          )
        })}
        {children}
      </Box>
    )
  }

  // dots
  return (
    <Box
      as="div"
      className={cm.cn(
        orientation === 'vertical' ? cm.stack(2) : cm.flex({ align: 'center', gap: 'sm' }),
        className,
      )}
    >
      {steps.map((s, i) => {
        const st = statusOf(i, s.status)
        const isLast = i === steps.length - 1
        return (
          <Box
            as="div"
            key={s.id}
            className={cm.cn(
              cm.flex({ align: 'center', gap: 'sm' }),
              !isLast ? cm.flex1 : undefined,
            )}
          >
            <Pressable
              as="button"
              type="button"
              data-mol-id={`stepper-step-${s.id}`}
              // Doc contract: in `dots` the handler fires for ANY step.
              // With no handler the dot is a non-interactive indicator.
              onClick={onStepClick ? () => onStepClick(s.id, i) : undefined}
              disabled={!onStepClick}
              aria-current={st === 'current' ? 'step' : undefined}
              className={cm.cn(
                cm.w(8),
                cm.h(8),
                cm.roundedFull,
                cm.flex({ align: 'center', justify: 'center' }),
                cm.cn(cm.textSize('xs'), cm.fontWeight('bold')),
              )}
            >
              {st === 'completed' ? '✓' : i + 1}
            </Pressable>
            <Box
              as="span"
              className={cm.cn(
                cm.textSize('xs'),
                st === 'current' ? cm.fontWeight('semibold') : cm.fontWeight('medium'),
              )}
            >
              {s.label}
            </Box>
            {!isLast && orientation === 'horizontal' && (
              <Box
                as="span"
                aria-hidden
                className={cm.cn(cm.flex1, cm.h(0 as const))}
                style={{ opacity: 0.2 }}
                webStyle={{ borderTop: '1px solid currentColor' }}
              />
            )}
          </Box>
        )
      })}
      {children}
    </Box>
  )
}
