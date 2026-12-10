import type { JSX } from 'react'

import { Path, Svg } from '@molecule/app-ui-react/elements'

import { untranslated } from './svg-attrs.js'
import type { OAuthLogoProps } from './types.js'

const BLUE_PATH =
  'M8.834 5.042a2.528 2.528 0 0 1-2.521-2.52A2.528 2.528 0 0 1 8.834 0a2.527 2.527 0 0 1 2.521 2.522v2.52h-2.521zm0 1.271a2.527 2.527 0 0 1 2.521 2.521 2.527 2.527 0 0 1-2.521 2.521H2.522A2.528 2.528 0 0 1 0 8.834a2.528 2.528 0 0 1 2.522-2.521h6.312z'
const GREEN_PATH =
  'M18.958 8.834a2.528 2.528 0 0 1 2.52-2.521A2.528 2.528 0 0 1 24 8.834a2.527 2.527 0 0 1-2.522 2.521h-2.52v-2.521zm-1.271 0a2.527 2.527 0 0 1-2.521 2.521 2.527 2.527 0 0 1-2.521-2.521V2.522A2.528 2.528 0 0 1 15.166 0a2.528 2.528 0 0 1 2.521 2.522v6.312z'
const YELLOW_PATH =
  'M15.166 18.958a2.528 2.528 0 0 1 2.521 2.52A2.528 2.528 0 0 1 15.166 24a2.527 2.527 0 0 1-2.521-2.522v-2.52h2.521zm0-1.271a2.527 2.527 0 0 1-2.521-2.521 2.527 2.527 0 0 1 2.521-2.521h6.312A2.528 2.528 0 0 1 24 15.166a2.528 2.528 0 0 1-2.522 2.521h-6.312z'
const RED_PATH =
  'M5.042 15.165a2.528 2.528 0 0 1-2.52 2.523A2.528 2.528 0 0 1 0 15.165a2.527 2.527 0 0 1 2.522-2.52h2.52v2.52zM6.313 15.165a2.527 2.527 0 0 1 2.521-2.52 2.527 2.527 0 0 1 2.521 2.52v6.313A2.528 2.528 0 0 1 8.834 24a2.528 2.528 0 0 1-2.521-2.522v-6.313z'

/**
 * Slack octothorpe brand mark. `mode='brand'` renders the official 4-color
 * mark (`#36C5F0`, `#2EB67D`, `#ECB22E`, `#E01E5A`); `mode='mono'` flattens
 * to `currentColor`.
 * @param props - Component props.
 */
export function SlackLogo({
  size = 20,
  className,
  mode = 'brand',
  ariaLabel = 'Slack',
  title,
}: OAuthLogoProps): JSX.Element {
  const isMono = mode === 'mono'
  return (
    <Svg
      {...untranslated}
      xmlns="http://www.w3.org/2000/svg"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      role={ariaLabel ? 'img' : undefined}
      aria-label={ariaLabel || undefined}
      aria-hidden={ariaLabel ? undefined : true}
      className={className}
      metadata={title ? { title } : undefined}
    >
      <Path fill={isMono ? 'currentColor' : '#36C5F0'} d={BLUE_PATH} />
      <Path fill={isMono ? 'currentColor' : '#2EB67D'} d={GREEN_PATH} />
      <Path fill={isMono ? 'currentColor' : '#ECB22E'} d={YELLOW_PATH} />
      <Path fill={isMono ? 'currentColor' : '#E01E5A'} d={RED_PATH} />
    </Svg>
  )
}
