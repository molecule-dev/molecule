import type { ReactElement, ReactNode } from 'react'
import { useState } from 'react'

import { useTranslation } from '@molecule/app-react'
import { slot } from '@molecule/app-react/render'
import { getClassMap } from '@molecule/app-ui'
import { Button, Card } from '@molecule/app-ui-react'
import { Box } from '@molecule/app-ui-react/elements'

/** SM-2-compatible grade values the caller uses to schedule the next review. */
export type SrsGrade = 'again' | 'hard' | 'good' | 'easy'

/** Props for {@link FlashcardCard}. */
export interface FlashcardCardProps {
  /** Front content (prompt). Optional when composing via `children`. */
  front?: ReactNode
  /** Back content (answer). Optional when composing via `children`. */
  back?: ReactNode
  /** Called when the user grades the card after revealing the answer. */
  onGrade?: (grade: SrsGrade) => void
  /** Optional progress / position. */
  progress?: ReactNode
  /** Initially show the answer. */
  defaultRevealed?: boolean
  /** Custom composable content rendered inside the card stack. */
  children?: ReactNode
  /** Extra classes. */
  className?: string
}

/** Props for {@link FlashcardCardProgress}. */
export interface FlashcardCardProgressProps {
  /** Progress content (e.g. "Card 3 of 20"). */
  children?: ReactNode
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props for {@link FlashcardCardBody}. */
export interface FlashcardCardBodyProps {
  /** Card face content (prompt or answer). */
  children?: ReactNode
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props for {@link FlashcardCardActions}. */
export interface FlashcardCardActionsProps {
  /** Action controls (e.g. reveal or grade buttons). */
  children?: ReactNode
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/**
 * Progress header region for composing a {@link FlashcardCard}.
 *
 * @param props - Component props (see {@link FlashcardCardProgressProps}).
 * @returns The rendered progress container.
 */
export function FlashcardCardProgress({
  children,
  className,
  dataMolId,
}: FlashcardCardProgressProps): ReactElement {
  const cm = getClassMap()
  return (
    <Box
      as="div"
      className={cm.cn(cm.textSize('xs'), cm.fontWeight('semibold'), cm.textCenter, className)}
      data-mol-id={dataMolId}
    >
      {children}
    </Box>
  )
}

/**
 * Primary face content region for composing a {@link FlashcardCard}.
 *
 * @param props - Component props (see {@link FlashcardCardBodyProps}).
 * @returns The rendered body container.
 */
export function FlashcardCardBody({
  children,
  className,
  dataMolId,
}: FlashcardCardBodyProps): ReactElement {
  const cm = getClassMap()
  return (
    <Box
      as="div"
      className={cm.cn(cm.sp('p', 6), cm.textCenter, cm.textSize('xl'), className)}
      data-mol-id={dataMolId}
    >
      {children}
    </Box>
  )
}

/**
 * Action grid region for composing grade or reveal controls inside a {@link FlashcardCard}.
 *
 * @param props - Component props (see {@link FlashcardCardActionsProps}).
 * @returns The rendered actions container.
 */
export function FlashcardCardActions({
  children,
  className,
  dataMolId,
}: FlashcardCardActionsProps): ReactElement {
  const cm = getClassMap()
  return (
    <Box
      as="div"
      className={cm.cn(cm.grid({ cols: 4, gap: 'sm' }), className)}
      data-mol-id={dataMolId}
    >
      {children}
    </Box>
  )
}

/**
 * Flashcard study component — front face → reveal back → SM-2 style
 * grade buttons (Again / Hard / Good / Easy). Apps own the
 * spaced-repetition scheduling logic.
 * @param props - Component props (see {@link FlashcardCardProps}).
 */
export function FlashcardCard({
  front,
  back,
  onGrade,
  progress: progressProp,
  defaultRevealed,
  children,
  className,
}: FlashcardCardProps): ReactElement {
  const progress = slot(progressProp)
  const hasChildren = slot(children) !== undefined
  const hasLegacy = front !== undefined || back !== undefined || Boolean(progress)
  const showLegacy = hasLegacy || !hasChildren
  const cm = getClassMap()
  const { t } = useTranslation()
  const [revealed, setRevealed] = useState(!!defaultRevealed)

  /**
   * Forwards the selected grade to the parent and resets the card to hidden.
   * @param g
   */
  function grade(g: SrsGrade): void {
    onGrade?.(g)
    setRevealed(false)
  }

  return (
    <Card className={className}>
      <Box as="div" className={cm.stack(4)}>
        {showLegacy && (
          <>
            {progress && (
              <Box
                as="div"
                className={cm.cn(cm.textSize('xs'), cm.fontWeight('semibold'), cm.textCenter)}
              >
                {progress}
              </Box>
            )}
            <Box as="div" className={cm.cn(cm.sp('p', 6), cm.textCenter, cm.cn(cm.textSize('xl')))}>
              {revealed ? back : front}
            </Box>
            {!revealed ? (
              <Button variant="solid" color="primary" onClick={() => setRevealed(true)}>
                {t('flashcard.reveal', {}, { defaultValue: 'Show answer' })}
              </Button>
            ) : (
              <Box as="div" className={cm.grid({ cols: 4, gap: 'sm' })}>
                <Button variant="outline" color="error" onClick={() => grade('again')}>
                  {t('flashcard.again', {}, { defaultValue: 'Again' })}
                </Button>
                <Button variant="outline" color="warning" onClick={() => grade('hard')}>
                  {t('flashcard.hard', {}, { defaultValue: 'Hard' })}
                </Button>
                <Button variant="outline" color="primary" onClick={() => grade('good')}>
                  {t('flashcard.good', {}, { defaultValue: 'Good' })}
                </Button>
                <Button variant="outline" color="success" onClick={() => grade('easy')}>
                  {t('flashcard.easy', {}, { defaultValue: 'Easy' })}
                </Button>
              </Box>
            )}
          </>
        )}
        {children}
      </Box>
    </Card>
  )
}
