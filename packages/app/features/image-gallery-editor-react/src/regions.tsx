import type { JSX } from 'react'

import { getClassMap } from '@molecule/app-ui'
import { Box } from '@molecule/app-ui-react/elements'

import type {
  ImageGalleryEditorCounterProps,
  ImageGalleryEditorDropZoneHintProps,
  ImageGalleryEditorDropZoneTitleProps,
  ImageGalleryEditorHeaderProps,
  ImageGalleryEditorStatusProps,
} from './ImageGalleryEditor.js'

/** Heading and photo counter row in a composed gallery. */
export function ImageGalleryEditorHeader({
  children,
  className,
  dataMolId,
}: ImageGalleryEditorHeaderProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Box
      as="div"
      className={cm.cn(cm.flex({ align: 'end', justify: 'between' }), cm.sp('mb', 6), className)}
      data-mol-id={dataMolId}
    >
      {children}
    </Box>
  )
}

/** Photo count in a composed gallery. */
export function ImageGalleryEditorCounter({
  children,
  className,
  dataMolId,
}: ImageGalleryEditorCounterProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Box
      as="span"
      className={cm.cn(
        cm.textSize('xs'),
        cm.fontWeight('bold'),
        cm.textMuted,
        cm.uppercase,
        cm.trackingWide,
        className,
      )}
      data-mol-id={dataMolId}
    >
      {children}
    </Box>
  )
}

/** Drop zone heading in a composed gallery. */
export function ImageGalleryEditorDropZoneTitle({
  children,
  className,
  dataMolId,
}: ImageGalleryEditorDropZoneTitleProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Box as="p" className={cm.cn(cm.fontWeight('bold'), className)} data-mol-id={dataMolId}>
      {children}
    </Box>
  )
}

/** Drop zone instructions in a composed gallery. */
export function ImageGalleryEditorDropZoneHint({
  children,
  className,
  dataMolId,
}: ImageGalleryEditorDropZoneHintProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Box
      as="p"
      className={cm.cn(cm.textSize('sm'), cm.textMuted, cm.sp('mt', 1), className)}
      data-mol-id={dataMolId}
    >
      {children}
    </Box>
  )
}

/** Gallery status message in a composed gallery. */
export function ImageGalleryEditorStatus({
  children,
  className,
  dataMolId,
}: ImageGalleryEditorStatusProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Box
      as="p"
      className={cm.cn(cm.sp('mt', 3), cm.textSize('xs'), cm.textMuted, className)}
      data-mol-id={dataMolId}
    >
      {children}
    </Box>
  )
}
