import type { JSX, ReactNode } from 'react'
import { useState } from 'react'

import { useTranslation } from '@molecule/app-react'
import { slot } from '@molecule/app-react/render'
import { getClassMap } from '@molecule/app-ui'
import { Button, Card } from '@molecule/app-ui-react'
import { Box, Pressable, Text } from '@molecule/app-ui-react/elements'

/** A single selectable answer option in a quiz question. */
export interface QuizOption {
  id: string
  label: ReactNode
}

/** Props for {@link QuizCard}. */
export interface QuizCardProps {
  /** The question text (optional when composing with `children`). */
  question?: ReactNode
  /** Answer options (optional when composing with `children`). */
  options?: QuizOption[]
  /** Id of the correct option — when provided, the component reveals correct/incorrect on submit. */
  correctId?: string
  /** Called when the user submits an answer. */
  onAnswer?: (optionId: string, correct?: boolean) => void
  /** Progress display — e.g. `2 / 10`. */
  progress?: ReactNode
  /** Optional countdown / timer node above the question. */
  timer?: ReactNode
  /** Explanation shown after submit. */
  explanation?: ReactNode
  /** Extra classes. */
  className?: string
  /** Custom card composition or additional content rendered below the quiz body. */
  children?: ReactNode
}

/**
 * Single quiz question card with multiple-choice options. Tracks its
 * own submit state and reveals correct/incorrect when `correctId` is
 * provided.
 * @param props - Component props (see {@link QuizCardProps}).
 */
export function QuizCard({
  question: questionProp,
  options,
  correctId,
  onAnswer,
  progress: progressProp,
  timer: timerProp,
  explanation: explanationProp,
  className,
  children,
}: QuizCardProps): JSX.Element {
  const question = slot(questionProp)
  const progress = slot(progressProp)
  const timer = slot(timerProp)
  const explanation = slot(explanationProp)
  const showLegacy = options !== undefined || Boolean(question || progress || timer || explanation)
  const cm = getClassMap()
  const { t } = useTranslation()
  const [selected, setSelected] = useState<string | null>(null)
  const [submitted, setSubmitted] = useState(false)

  /** Validate selection and fire onAnswer with correctness flag. */
  function submit(): void {
    if (!selected || submitted) return
    setSubmitted(true)
    onAnswer?.(selected, correctId ? selected === correctId : undefined)
  }

  return (
    <Card className={className}>
      <Box as="div" className={cm.stack(4)}>
        {showLegacy && (
          <>
            <Box
              as="header"
              className={cm.flex({ justify: 'between', align: 'center', gap: 'sm' })}
            >
              {progress && (
                <Text as="span" className={cm.cn(cm.textSize('xs'), cm.fontWeight('semibold'))}>
                  {progress}
                </Text>
              )}
              {timer}
            </Box>
            <Text as="h2" className={cm.cn(cm.textSize('lg'), cm.fontWeight('bold'))}>
              {question}
            </Text>
            <Box as="div" className={cm.stack(2)}>
              {(options ?? []).map((o) => {
                const isSelected = o.id === selected
                const isCorrect = submitted && correctId && o.id === correctId
                const isWrong = submitted && correctId && isSelected && o.id !== correctId
                return (
                  <Pressable
                    as="button"
                    key={o.id}
                    type="button"
                    onClick={() => !submitted && setSelected(o.id)}
                    disabled={submitted}
                    aria-pressed={isSelected}
                    data-mol-id="quiz-card-option"
                    data-correct={isCorrect ? 'true' : undefined}
                    data-wrong={isWrong ? 'true' : undefined}
                    className={cm.cn(
                      cm.flex({ align: 'center', gap: 'sm' }),
                      cm.sp('px', 3),
                      cm.sp('py', 2),
                      cm.textSize('sm'),
                      cm.cursorPointer,
                      cm.touchTargetCompact,
                      isSelected ? cm.fontWeight('semibold') : cm.fontWeight('medium'),
                    )}
                    /* mol-bespoke-button: full-width answer ROW, not a CTA — it
                       wraps to multiple lines and stays left-aligned, which the
                       fixed-height `cm.button()` tiers cannot do, and its border
                       carries a right/wrong verdict no button variant expresses.
                       Every colour is a theme token now (`#22c55e` / `#ef4444` /
                       `rgba(0,0,0,0.15)` ignored the theme and lost the verdict
                       contrast in dark mode); compact touch floor applied. */
                    style={{ borderRadius: 8 }}
                    webStyle={{
                      border: `1px solid ${
                        isCorrect
                          ? 'var(--mol-color-success, #22c55e)'
                          : isWrong
                            ? 'var(--mol-color-error, #ef4444)'
                            : isSelected
                              ? 'currentColor'
                              : 'var(--mol-color-border, rgba(128,128,128,0.35))'
                      }`,
                      background: isCorrect
                        ? 'color-mix(in srgb, var(--mol-color-success, #22c55e) 12%, transparent)'
                        : isWrong
                          ? 'color-mix(in srgb, var(--mol-color-error, #ef4444) 12%, transparent)'
                          : undefined,
                    }}
                  >
                    <Text as="span">{o.label}</Text>
                    {isCorrect && (
                      <Text as="span" aria-hidden>
                        ✓
                      </Text>
                    )}
                    {isWrong && (
                      <Text as="span" aria-hidden>
                        ×
                      </Text>
                    )}
                  </Pressable>
                )
              })}
            </Box>
            {!submitted ? (
              <Button variant="solid" color="primary" onClick={submit} disabled={!selected}>
                {t('quizCard.submit', {}, { defaultValue: 'Submit answer' })}
              </Button>
            ) : (
              explanation && (
                <Text as="p" className={cm.textSize('sm')}>
                  {explanation}
                </Text>
              )
            )}
          </>
        )}
        {children}
      </Box>
    </Card>
  )
}
