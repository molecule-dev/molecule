import type { Component } from 'solid-js'

import { getClassMap } from '@molecule/app-ui'

import type {
  ImageGalleryEditorCounterProps,
  ImageGalleryEditorDropZoneHintProps,
  ImageGalleryEditorDropZoneTitleProps,
  ImageGalleryEditorHeaderProps,
  ImageGalleryEditorStatusProps,
} from './types.js'

/** Heading and photo counter row in a composed gallery. */
export const ImageGalleryEditorHeader: Component<ImageGalleryEditorHeaderProps> = (props) => {
  const cm = getClassMap()
  return (
    <div
      class={cm.cn(cm.flex({ align: 'end', justify: 'between' }), cm.sp('mb', 6), props.className)}
      data-mol-id={props.dataMolId}
    >
      {props.children}
    </div>
  )
}

/** Photo count in a composed gallery. */
export const ImageGalleryEditorCounter: Component<ImageGalleryEditorCounterProps> = (props) => {
  const cm = getClassMap()
  return (
    <span
      class={cm.cn(
        cm.textSize('xs'),
        cm.fontWeight('bold'),
        cm.textMuted,
        cm.uppercase,
        cm.trackingWide,
        props.className,
      )}
      data-mol-id={props.dataMolId}
    >
      {props.children}
    </span>
  )
}

/** Drop zone heading in a composed gallery. */
export const ImageGalleryEditorDropZoneTitle: Component<ImageGalleryEditorDropZoneTitleProps> = (
  props,
) => {
  const cm = getClassMap()
  return (
    <p class={cm.cn(cm.fontWeight('bold'), props.className)} data-mol-id={props.dataMolId}>
      {props.children}
    </p>
  )
}

/** Drop zone instructions in a composed gallery. */
export const ImageGalleryEditorDropZoneHint: Component<ImageGalleryEditorDropZoneHintProps> = (
  props,
) => {
  const cm = getClassMap()
  return (
    <p
      class={cm.cn(cm.textSize('sm'), cm.textMuted, cm.sp('mt', 1), props.className)}
      data-mol-id={props.dataMolId}
    >
      {props.children}
    </p>
  )
}

/** Gallery status message in a composed gallery. */
export const ImageGalleryEditorStatus: Component<ImageGalleryEditorStatusProps> = (props) => {
  const cm = getClassMap()
  return (
    <p
      class={cm.cn(cm.sp('mt', 3), cm.textSize('xs'), cm.textMuted, props.className)}
      data-mol-id={props.dataMolId}
    >
      {props.children}
    </p>
  )
}
