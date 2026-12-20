/**
 * A visually distinct settings section (bordered rounded card by default)
 * with optional expand/collapse behavior and a collapsed summary line.
 *
 * @module
 */

import { defineComponent, h, type PropType, type VNodeChild } from 'vue'

import { SettingsSectionFrame } from './sectionFrame.js'

/**
 * Displays a visually distinct settings section (bordered rounded card by default)
 * with optional expand/collapse behavior and a collapsed summary line.
 */
export const SettingsSection = defineComponent({
  name: 'SettingsSection',
  props: {
    title: String,
    headingId: String,
    description: String,
    className: String,
    dataMolId: String,
    children: null,
    variant: {
      type: String as PropType<'card' | 'plain'>,
      default: 'card',
    },
    collapsible: {
      type: Boolean,
      default: false,
    },
    defaultOpen: {
      type: Boolean,
      default: true,
    },
    open: {
      type: Boolean,
      default: undefined,
    },
    onOpenChange: Function as PropType<(open: boolean) => void>,
    summary: String,
  },
  setup(props, { slots }) {
    return (): VNodeChild =>
      h(
        SettingsSectionFrame,
        {
          title: props.title,
          headingId: props.headingId,
          description: props.description,
          className: props.className,
          dataMolId: props.dataMolId,
          children: props.children,
          variant: props.variant,
          collapsible: props.collapsible,
          defaultOpen: props.defaultOpen,
          open: props.open,
          onOpenChange: props.onOpenChange,
          summary: props.summary,
        },
        slots.default ? { default: slots.default } : undefined,
      )
  },
})
