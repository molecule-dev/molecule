/**
 * Internal shared section card + collapsible chrome used by {@link SettingsSection}
 * and built-in sections that show an inline spinner or device count beside the heading.
 *
 * Not re-exported from the package barrel so the public `SettingsSection` keeps
 * zero named node-slot props.
 *
 * @module
 */

import { defineComponent, h, type PropType, ref, type VNodeChild } from 'vue'

import { getClassMap } from '@molecule/app-ui'
import { Flex, Icon } from '@molecule/app-ui-vue'
import { toChildArray } from '@molecule/app-vue'

let nextSectionId = 0

/**
 * Internal section frame with optional private `headerAddon` beside the heading.
 */
export const SettingsSectionFrame = defineComponent({
  name: 'SettingsSectionFrame',
  props: {
    title: String,
    headingId: String,
    headerAddon: null,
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
    const cm = getClassMap()
    const instanceId = ++nextSectionId
    const generatedHeadingId = `mol-settings-section-${instanceId}-heading`
    const contentId = `mol-settings-section-${instanceId}-content`
    const internalOpen = ref(props.defaultOpen)

    return (): VNodeChild => {
      const resolvedHeadingId = props.headingId ?? (props.title ? generatedHeadingId : undefined)
      const isOpen = props.collapsible ? (props.open ?? internalOpen.value) : true

      const handleToggle = (): void => {
        const next = !isOpen
        if (props.open === undefined) internalOpen.value = next
        props.onOpenChange?.(next)
      }

      const cardClass =
        props.variant === 'card'
          ? cm.cn(cm.borderWidth(1), cm.borderColor('border'), cm.cornerRadius('xl'), cm.sp('p', 4))
          : undefined

      const canCollapse = props.collapsible && Boolean(props.title)
      const headerAddonNodes = toChildArray(
        slots.headerAddon ? slots.headerAddon() : props.headerAddon,
      )
      const hasHeaderAddon = headerAddonNodes.length > 0
      const bodyChildren = toChildArray(slots.default ? slots.default() : props.children)

      return h(
        'section',
        {
          class: cm.cn(cardClass, props.className) || undefined,
          'aria-labelledby': props.title && resolvedHeadingId ? resolvedHeadingId : undefined,
          'data-mol-id': props.dataMolId,
        },
        [
          props.title
            ? canCollapse
              ? h(Flex, { align: 'center', justify: 'between', gap: 'sm' }, () => [
                  h(
                    'button',
                    {
                      type: 'button',
                      onClick: handleToggle,
                      'aria-expanded': isOpen,
                      'aria-controls': contentId,
                      'data-mol-id': props.dataMolId ? `${props.dataMolId}-toggle` : undefined,
                      class: cm.cn(
                        cm.flex({ align: 'center', gap: 'sm' }),
                        cm.flex1,
                        cm.minW(0),
                        cm.sp('px', 2),
                        cm.sp('py', 1),
                        cm.sp('mx', -2),
                        cm.sp('my', -1),
                        cm.cornerRadius('lg'),
                        cm.bgColor('transparent'),
                        cm.borderWidth(0),
                        cm.textAlign('left'),
                        cm.cursorPointer,
                        cm.transition('colors'),
                        cm.when({ on: 'hover' }).bgColor('surface-secondary'),
                        cm.when({ on: 'focus-visible' }).bgColor('surface-secondary'),
                      ),
                    },
                    [
                      h(
                        'h3',
                        { id: resolvedHeadingId, class: cm.cn(cm.sectionHeading, cm.minW(0)) },
                        [props.title],
                      ),
                      h(Icon, {
                        name: isOpen ? 'chevron-down' : 'chevron-right',
                        size: 16,
                        'aria-hidden': true,
                        className: cm.cn(cm.sp('ml', 'auto'), cm.shrink0, cm.textMuted),
                      }),
                    ],
                  ),
                  ...headerAddonNodes,
                ])
              : hasHeaderAddon
                ? h(
                    Flex,
                    { align: 'center', justify: 'between', gap: 'sm', className: cm.sp('mb', 3) },
                    () => [
                      h('h3', { id: resolvedHeadingId, class: cm.cn(cm.sectionHeading) }, [
                        props.title,
                      ]),
                      ...headerAddonNodes,
                    ],
                  )
                : h(
                    'h3',
                    { id: resolvedHeadingId, class: cm.cn(cm.sectionHeading, cm.sp('mb', 3)) },
                    [props.title],
                  )
            : null,
          canCollapse && !isOpen && props.summary
            ? h('div', { class: cm.cn(cm.textSize('sm'), cm.textMuted, cm.sp('mt', 1.5)) }, [
                props.summary,
              ])
            : null,
          ...(canCollapse
            ? [
                h(
                  'div',
                  {
                    id: contentId,
                    role: 'region',
                    'aria-labelledby': resolvedHeadingId,
                    'aria-hidden': !isOpen || undefined,
                    class: cm.sp('mt', 3),
                    style: isOpen ? undefined : { display: 'none' },
                  },
                  [
                    ...(props.description
                      ? [
                          h(
                            'p',
                            { class: cm.cn(cm.textSize('sm'), cm.textMuted, cm.sp('mb', 3)) },
                            [props.description],
                          ),
                        ]
                      : []),
                    ...bodyChildren,
                  ],
                ),
              ]
            : [
                ...(props.description
                  ? [
                      h('p', { class: cm.cn(cm.textSize('sm'), cm.textMuted, cm.sp('mb', 3)) }, [
                        props.description,
                      ]),
                    ]
                  : []),
                ...bodyChildren,
              ]),
        ],
      )
    }
  },
})
