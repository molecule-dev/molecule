import type { JSX, ReactNode } from 'react'
import { useState } from 'react'

import { useTranslation } from '@molecule/app-react'
import { getClassMap } from '@molecule/app-ui'
import {
  Box,
  Path,
  Pressable,
  Svg,
  SvgDefs,
  SvgLinearGradient,
  Text,
} from '@molecule/app-ui-react/elements'

/** Props for {@link RatingDisplay}. */
export interface RatingDisplayProps {
  /** Rating value (0–max). Fractional supported. */
  value: number
  /** Maximum rating. Defaults to 5. */
  max?: number
  /** Optional review count shown after the stars. */
  reviewCount?: number
  /** Called when the review-count is clicked (renders it as a button). */
  onReviewsClick?: () => void
  /** Size preset. */
  size?: 'sm' | 'md' | 'lg'
  /** Interactive mode — star clicks call `onChange(starIndex + 1)`. */
  onChange?: (value: number) => void
  /** Accessible label override; defaults to the translated `Rating: {value} of {max}`. */
  ariaLabel?: string
  /** Extra classes. */
  className?: string
  /** Optional custom content rendered inside the root element after the stars and review count. */
  children?: ReactNode
}

const SIZE_PX = { sm: 12, md: 16, lg: 20 } as const

/**
 * Renders a single SVG star with a fractional fill gradient.
 * @param props - Star fill fraction (0–1) + pixel size.
 */
function Star({ fill, size }: { fill: number; size: number }): JSX.Element {
  const path =
    'M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z'
  // One random gradient id per star, minted once when the star mounts (as every
  // framework's rating display names it), so no render reads `Math.random()`.
  const [id] = useState(() => `star-grad-${Math.random().toString(36).slice(2, 9)}`)
  const offset: `${number}%` = `${fill * 100}%`
  return (
    <Svg width={size} height={size} viewBox="0 0 24 24" aria-hidden>
      <SvgDefs>
        <SvgLinearGradient
          id={id}
          stops={[
            { offset, stopColor: 'currentColor' },
            { offset, stopColor: 'currentColor', stopOpacity: 0.25 },
          ]}
        />
      </SvgDefs>
      <Path d={path} fill={`url(#${id})`} />
    </Svg>
  )
}

/**
 * Star-rating display supporting fractional values and an optional
 * review-count tail. When `onChange` is provided each star becomes an
 * interactive button.
 *
 * The stars sit in an inner span that carries the rating label — `role="img"`
 * when read-only, `role="group"` (holding the rate buttons) in interactive
 * mode — and the root is a plain flex span: an image's children are
 * presentational, so buttons under `role="img"` would vanish for assistive
 * technology.
 *
 * Uses inline SVG stars so the component works without icon-font fallback.
 * @param props - Component props (see {@link RatingDisplayProps}).
 */
export function RatingDisplay({
  value,
  max = 5,
  reviewCount,
  onReviewsClick,
  size = 'md',
  onChange,
  ariaLabel,
  className,
  children,
}: RatingDisplayProps): JSX.Element {
  const { t } = useTranslation()
  const cm = getClassMap()
  const px = SIZE_PX[size]
  const stars = Array.from({ length: max }, (_, i) => {
    const fill = Math.max(0, Math.min(1, value - i))
    return { i, fill }
  })
  // One flex row shared by the root and the stars span, so wrapping the stars
  // in the inner span leaves the layout as it was.
  const starsLayout = cm.flex({ align: 'center', gap: 'xs' })
  const label =
    ariaLabel ??
    t('ratingDisplay.aria.rating', { value, max }, { defaultValue: 'Rating: {{value}} of {{max}}' })
  return (
    <Box as="span" className={cm.cn(starsLayout, className)}>
      <Box as="span" className={starsLayout} role={onChange ? 'group' : 'img'} aria-label={label}>
        {stars.map(({ i, fill }) =>
          onChange ? (
            <Pressable
              as="button"
              key={i}
              type="button"
              onClick={() => onChange(i + 1)}
              aria-pressed={i + 1 <= Math.round(value)}
              aria-label={t(
                'ratingDisplay.aria.rate',
                { value: i + 1, max },
                { defaultValue: 'Rate {{value}} of {{max}}' },
              )}
            >
              <Star fill={fill} size={px} />
            </Pressable>
          ) : (
            <Star key={i} fill={fill} size={px} />
          ),
        )}
      </Box>
      {reviewCount !== undefined &&
        (onReviewsClick ? (
          <Pressable
            as="button"
            type="button"
            onClick={onReviewsClick}
            className={cm.cn(cm.textSize('sm'), cm.link)}
          >
            ({reviewCount})
          </Pressable>
        ) : (
          <Text as="span" className={cm.textSize('sm')}>
            ({reviewCount})
          </Text>
        ))}
      {children}
    </Box>
  )
}
