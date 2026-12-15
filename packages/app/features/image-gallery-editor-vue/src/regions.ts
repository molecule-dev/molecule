import { defineComponent, h } from 'vue'

import { getClassMap } from '@molecule/app-ui'
import { toChildArray } from '@molecule/app-vue'

/** Heading and photo counter row in a composed gallery. */
export const ImageGalleryEditorHeader = defineComponent({
  name: 'ImageGalleryEditorHeader',
  props: { children: null, className: String, dataMolId: String },
  setup(props, { slots }) {
    const cm = getClassMap()
    return () =>
      h(
        'div',
        {
          class: cm.cn(
            cm.flex({ align: 'end', justify: 'between' }),
            cm.sp('mb', 6),
            props.className,
          ),
          'data-mol-id': props.dataMolId,
        },
        toChildArray(slots.default ? slots.default() : props.children),
      )
  },
})

/** Photo count in a composed gallery. */
export const ImageGalleryEditorCounter = defineComponent({
  name: 'ImageGalleryEditorCounter',
  props: { children: null, className: String, dataMolId: String },
  setup(props, { slots }) {
    const cm = getClassMap()
    return () =>
      h(
        'span',
        {
          class: cm.cn(
            cm.textSize('xs'),
            cm.fontWeight('bold'),
            cm.textMuted,
            cm.uppercase,
            cm.trackingWide,
            props.className,
          ),
          'data-mol-id': props.dataMolId,
        },
        toChildArray(slots.default ? slots.default() : props.children),
      )
  },
})

/** Drop zone heading in a composed gallery. */
export const ImageGalleryEditorDropZoneTitle = defineComponent({
  name: 'ImageGalleryEditorDropZoneTitle',
  props: { children: null, className: String, dataMolId: String },
  setup(props, { slots }) {
    const cm = getClassMap()
    return () =>
      h(
        'p',
        { class: cm.cn(cm.fontWeight('bold'), props.className), 'data-mol-id': props.dataMolId },
        toChildArray(slots.default ? slots.default() : props.children),
      )
  },
})

/** Drop zone instructions in a composed gallery. */
export const ImageGalleryEditorDropZoneHint = defineComponent({
  name: 'ImageGalleryEditorDropZoneHint',
  props: { children: null, className: String, dataMolId: String },
  setup(props, { slots }) {
    const cm = getClassMap()
    return () =>
      h(
        'p',
        {
          class: cm.cn(cm.textSize('sm'), cm.textMuted, cm.sp('mt', 1), props.className),
          'data-mol-id': props.dataMolId,
        },
        toChildArray(slots.default ? slots.default() : props.children),
      )
  },
})

/** Gallery status message in a composed gallery. */
export const ImageGalleryEditorStatus = defineComponent({
  name: 'ImageGalleryEditorStatus',
  props: { children: null, className: String, dataMolId: String },
  setup(props, { slots }) {
    const cm = getClassMap()
    return () =>
      h(
        'p',
        {
          class: cm.cn(cm.sp('mt', 3), cm.textSize('xs'), cm.textMuted, props.className),
          'data-mol-id': props.dataMolId,
        },
        toChildArray(slots.default ? slots.default() : props.children),
      )
  },
})
