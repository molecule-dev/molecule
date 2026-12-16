/**
 * A heading, description and content for a custom settings section.
 *
 * @module
 */

import { defineComponent, h, type VNodeChild } from 'vue'

import { getClassMap } from '@molecule/app-ui'
import { toChildArray } from '@molecule/app-vue'

/** Renders a custom settings section with optional heading and description. */
export const SettingsSection = defineComponent({
  name: 'SettingsSection',
  props: {
    title: String,
    headingId: String,
    description: String,
    className: String,
    dataMolId: String,
    children: null,
  },
  setup(props, { slots }) {
    const cm = getClassMap()
    return (): VNodeChild =>
      h(
        'section',
        {
          class: cm.cn(props.className) || undefined,
          'aria-labelledby': props.title && props.headingId ? props.headingId : undefined,
          'data-mol-id': props.dataMolId,
        },
        [
          ...(props.title
            ? [
                h(
                  'h3',
                  { id: props.headingId, class: cm.cn(cm.sectionHeading, cm.sp('mb', 3)) },
                  props.title,
                ),
              ]
            : []),
          ...(props.description
            ? [
                h(
                  'p',
                  { class: cm.cn(cm.textSize('sm'), cm.textMuted, cm.sp('mb', 3)) },
                  props.description,
                ),
              ]
            : []),
          ...toChildArray(slots.default ? slots.default() : props.children),
        ],
      )
  },
})
