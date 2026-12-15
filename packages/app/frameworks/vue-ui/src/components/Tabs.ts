/**
 * Vue Tabs UI component with UIClassMap-driven styling.
 *
 * @module
 */

import {
  type ComponentPublicInstance,
  defineComponent,
  h,
  type PropType,
  ref,
  toRaw,
  useId,
} from 'vue'

import { domElement } from '@molecule/app-overlay-dom'
import type { Size } from '@molecule/app-ui'
import { getClassMap } from '@molecule/app-ui'

import type { TabItem, TabsProps } from '../types.js'
import { childProp, classOf, defaultChildren, restAttrs, styleOf } from '../utilities/attrs.js'
import { useElementRef } from '../utilities/elementRef.js'
import { setDisplayName } from './displayName.js'

/**
 * Vue Tabs UI component with UIClassMap-driven styling.
 *
 * Faithful port of `@molecule/app-ui-react`'s Tabs: a `role="tablist"` row of
 * `role="tab"` buttons (the active one styled through its `data-state`
 * attribute, the only Tab stop via a roving tabindex) and the active item's
 * content in a `role="tabpanel"`. Selection is uncontrolled (`defaultValue` /
 * the first item) unless `value` is set; `change` (React's `onChange`)
 * receives the picked value in both modes. Arrow keys follow WAI-ARIA APG
 * "automatic activation": Left/Right/Home/End move BOTH focus and the active
 * tab, skipping disabled tabs.
 */
export const Tabs = defineComponent({
  name: 'MTabs',
  inheritAttrs: false,
  props: {
    children: childProp,
    items: {
      type: Array as PropType<TabItem<string>[]>,
      required: true,
    },
    value: String as PropType<TabsProps<string>['value']>,
    defaultValue: String as PropType<TabsProps<string>['defaultValue']>,
    variant: String as PropType<TabsProps<string>['variant']>,
    size: String as PropType<Size>,
    fitted: {
      type: Boolean,
      default: false,
    },
    className: String,
    style: [String, Object] as PropType<TabsProps<string>['style']>,
    testId: String,
    disabled: Boolean,
  },
  emits: { change: (_value: string) => true },
  setup(props, { attrs, slots, emit, expose }) {
    const cm = getClassMap()
    const element = useElementRef<HTMLDivElement>(expose)
    const internalValue = ref<string | undefined>(
      props.defaultValue ?? props.items.find((item) => !item.disabled)?.value,
    )
    // Per-instance id prefix: bare `tab-${value}` ids collided whenever two
    // Tabs instances on one page shared a tab value (e.g. both have an
    // "overview" tab) — aria-labelledby/aria-controls then resolved to the
    // OTHER instance's elements. Allocated once per instance, like React's
    // `useId()`; the conformance normalizer renumbers ids by appearance.
    const idBase = `mol-tabs-${useId()}`
    // React's `useRef` is not reactive; a plain object keeps the same shape
    // without making every patch's ref callback a state write (a reactive
    // store here re-triggers the render effect it runs inside).
    const selectedValue = (): string | undefined => {
      const requested = props.value ?? internalValue.value
      return props.items.some((item) => item.value === requested && !item.disabled)
        ? requested
        : props.items.find((item) => !item.disabled)?.value
    }
    const tabRefs: Record<string, ReturnType<typeof domElement>> = {}

    const selectTab = (tabValue: string): void => {
      if (props.value === undefined) {
        internalValue.value = tabValue
      }
      emit('change', tabValue)
    }

    // WAI-ARIA APG "automatic activation" tabs pattern: roving tabindex
    // (only the active tab is a Tab stop — see `tabindex` below) plus
    // Left/Right/Home/End moving BOTH focus and the active tab, so keyboard
    // users never have to Tab through every trigger to reach the one they
    // want. Disabled tabs are skipped; a disabled Tabs disables every tab.
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.altKey || event.ctrlKey || event.metaKey) return
      const enabled = props.disabled ? [] : props.items.filter((item) => !item.disabled)
      if (enabled.length === 0) return
      const activeValue = selectedValue()
      const currentIndex = enabled.findIndex((item) => item.value === activeValue)

      let nextIndex: number
      switch (event.key) {
        case 'ArrowRight':
          nextIndex = currentIndex === -1 ? 0 : (currentIndex + 1) % enabled.length
          break
        case 'ArrowLeft':
          nextIndex = currentIndex === -1 ? 0 : (currentIndex - 1 + enabled.length) % enabled.length
          break
        case 'Home':
          nextIndex = 0
          break
        case 'End':
          nextIndex = enabled.length - 1
          break
        default:
          return
      }
      event.preventDefault()
      const nextValue = enabled[nextIndex].value
      selectTab(nextValue)
      tabRefs[nextValue]?.focus()
    }

    return () => {
      const activeValue = selectedValue()
      const activeItem = props.items.find((item) => item.value === activeValue)
      // Item `icon` / `content` are VNodes carried inside a data prop, and the
      // values a component receives may sit inside a reactive object (the
      // conformance adapter keeps its case props deeply reactive). Rendering a
      // proxied vnode both tracks its properties in this render effect and is
      // written back to during the vnode's own mount (a component vnode has
      // its instance recorded on it), which re-triggers this very update in a
      // loop. Vue keeps vnodes out of reactivity (its own `markRaw` guidance),
      // so render the underlying vnode.
      const rawContent = activeItem ? toRaw(activeItem.content) : undefined

      return h(
        'div',
        {
          ref: element,
          class: cm.cn(...classOf(props.className, attrs)),
          style: styleOf(props.style, attrs),
          'data-testid': props.testId,
          ...restAttrs(attrs),
        },
        [
          h(
            'div',
            {
              class: cm.cn(
                cm.tabsList({ variant: props.variant, size: props.size }),
                props.fitted && cm.tabsFitted,
              ),
              role: 'tablist',
            },
            props.items.map((item) => {
              const isActive = item.value === activeValue
              return h(
                'button',
                {
                  key: item.value,
                  ref: (node: Element | ComponentPublicInstance | null) => {
                    tabRefs[item.value] = domElement(node)
                  },
                  id: `${idBase}-tab-${item.value}`,
                  type: 'button',
                  role: 'tab',
                  'aria-selected': isActive,
                  // Only the tab whose panel is actually rendered (the active
                  // one, when its item has content) may name it: an
                  // `aria-controls` pointing at nothing (an inactive tab's, or
                  // a content-less active item's) fails axe
                  // `aria-valid-attr-value` and misleads assistive tech.
                  'aria-controls':
                    isActive && item.content != null && typeof item.content !== 'boolean'
                      ? `${idBase}-tabpanel-${item.value}`
                      : undefined,
                  // The ACTIVE look itself stays a `data-[state=active]` CSS
                  // attribute selector baked into `cm.tabsTrigger()`'s output
                  // (see core/ui's `TabsClassOptions` doc) — this attribute is
                  // what those selectors key off, it is not a class option.
                  'data-state': isActive ? 'active' : 'inactive',
                  // Roving tabindex: only the active tab is a Tab stop —
                  // arrow keys (handled on each tab) move focus among the rest.
                  tabindex: isActive ? 0 : -1,
                  disabled: props.disabled || item.disabled,
                  // A disabled native button ignores a click in the browser; Vue's
                  // own listener is attached, so it checks the same condition.
                  onClick: () => {
                    if (props.disabled || item.disabled) return
                    selectTab(item.value)
                  },
                  // The arrow keys act on the focused tab (the tablist itself never
                  // takes focus), so the handler sits on each tab.
                  onKeydown: handleKeyDown,
                  class: cm.cn(
                    cm.tabsTrigger({ variant: props.variant, size: props.size }),
                    props.fitted && cm.tabTriggerFitted,
                  ),
                },
                [
                  !!item.icon &&
                    h('span', { class: cm.tabTriggerIcon }, toRaw(item.icon) ?? undefined),
                  item.label,
                ],
              )
            }),
          ),
          activeItem?.content != null &&
            typeof activeItem.content !== 'boolean' &&
            h(
              'div',
              {
                role: 'tabpanel',
                id: `${idBase}-tabpanel-${activeValue}`,
                'aria-labelledby': `${idBase}-tab-${activeValue}`,
                class: cm.tabsContent({ variant: props.variant, size: props.size }),
              },
              rawContent ?? undefined,
            ),
          ...(defaultChildren(slots.default, props.children) ?? []),
        ],
      )
    }
  },
})

setDisplayName(Tabs, 'Tabs')
