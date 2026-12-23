/**
 * The work tray: one full-width row of chips — plan, background tasks, tests,
 * uncommitted files — that sits UNDER the composer's rounded top edge like a
 * layer behind it. The row holds the sections: each is a `DockStrip` that draws
 * its chip where it stands, so the chips keep the order the sections are given
 * in, and, when its chip is open, its detail below the row; one section is open
 * at a time. The tray has a top, left and right border and no bottom edge: the
 * composer is drawn over its lower 8px.
 *
 * Vue counterpart of `@molecule/app-ide-react`'s `WorkCard` (see that file
 * for the design notes): the same DOM for the same input, the same tray
 * state. The strips are the default slot; the tray provides
 * `WorkTrayContext` (its fields are refs, as the Vue `DockStrip` reads them)
 * and renders the header element (which holds the slot) and the detail element
 * inside one bordered frame. The component is a part (React renders it inside ChatPanel
 * without exporting it), so it lives in `src/parts/`.
 *
 * @module
 */

import {
  defineComponent,
  h,
  onMounted,
  onUnmounted,
  onUpdated,
  type PropType,
  provide,
  ref,
  type VNodeChild,
} from 'vue'

import { useThemeMode } from '@molecule/app-vue'

import { WorkTrayContext } from './DockStrip.js'

/**
 * Collect visible chip elements, flattening `display: contents` portal wrappers.
 *
 * @param container - The chips container element.
 * @returns The visible chip elements inside the container.
 */
function collectVisibleChips(container: HTMLElement): HTMLElement[] {
  const out: HTMLElement[] = []
  for (const child of Array.from(container.children)) {
    if (!(child instanceof HTMLElement)) continue
    if (child.style.display === 'contents') {
      out.push(...collectVisibleChips(child))
      continue
    }
    if (child.getBoundingClientRect().width > 0) {
      out.push(child)
    }
  }
  return out
}

/** Props for {@link WorkCard}. */
export interface WorkCardProps {
  /** Status chips (plan, background tasks, tests, package updates, etc.). */
  children?: VNodeChild
  /**
   * Optional primary action strip (the Commit split-button). Sits right-aligned
   * on the same row while everything fits cleanly, and drops into a dedicated
   * hairline-separated footer strip when the tray would otherwise wrap into a
   * jagged staircase.
   */
  action?: VNodeChild
  /** Quiet left-hand summary shown opposite `action` when the tray stacks into two rows. */
  actionSummary?: VNodeChild
}

/**
 * Renders the composer work tray, keeping chips and primary action on one row
 * when they fit and stacking cleanly into two hairline-separated rows when narrow.
 *
 * @param props - See {@link WorkCardProps}.
 * @returns The work tray element.
 */
export const WorkCard = defineComponent({
  name: 'WorkCard',
  props: {
    /**
     * Optional primary action strip (the Commit split-button). Sits right-aligned
     * on the same row while everything fits cleanly, and drops into a dedicated
     * hairline-separated footer strip when the tray would otherwise wrap into a
     * jagged staircase.
     */
    action: {
      type: null as PropType<VNodeChild> | null,
      required: false,
      default: undefined,
    },
    /** Quiet left-hand summary shown opposite `action` when the tray stacks into two rows. */
    actionSummary: {
      type: null as PropType<VNodeChild> | null,
      required: false,
      default: undefined,
    },
  },
  setup(props, { slots }) {
    const mode = useThemeMode()
    const detailEl = ref<HTMLElement | null>(null)
    const openId = ref<string | null>(null)
    const stacked = ref(false)
    const cardRef = ref<HTMLElement | null>(null)
    const chipsMeasureRef = ref<HTMLElement | null>(null)
    const actionMeasureRef = ref<HTMLElement | null>(null)

    provide(WorkTrayContext, {
      detailEl,
      openId,
      toggle: (id: string): void => {
        openId.value = openId.value === id ? null : id
      },
    })

    let ro: ResizeObserver | null = null
    let observed: readonly HTMLElement[] = []

    const disconnectObserver = (): void => {
      ro?.disconnect()
      ro = null
      observed = []
    }

    const hasActionNode = (node: VNodeChild | undefined): boolean =>
      node != null && node !== false && (!Array.isArray(node) || node.length > 0)

    const syncLayout = (): void => {
      const actionNode = props.action ?? slots.action?.()
      if (!hasActionNode(actionNode)) {
        disconnectObserver()
        if (stacked.value) stacked.value = false
        return
      }
      const cardEl = cardRef.value
      const chipsEl = chipsMeasureRef.value
      const actionEl = actionMeasureRef.value
      if (!cardEl || !chipsEl || !actionEl) {
        disconnectObserver()
        return
      }

      const evaluate = (): void => {
        const available = cardEl.clientWidth - 12 // 6px horizontal padding each side
        if (available <= 0) {
          if (stacked.value) stacked.value = false
          return
        }
        const chipChildren = collectVisibleChips(chipsEl)
        if (chipChildren.length === 0) {
          if (stacked.value) stacked.value = false
          return
        }
        const chipsWidth =
          chipChildren.reduce((sum, el) => sum + el.getBoundingClientRect().width, 0) +
          Math.max(0, chipChildren.length - 1) * 6
        const actionWidth = actionEl.getBoundingClientRect().width
        const needsStack = chipsWidth + 8 + actionWidth > available
        if (stacked.value !== needsStack) stacked.value = needsStack
      }

      evaluate()
      if (typeof ResizeObserver === 'undefined') return
      const nextObserved = [cardEl, chipsEl, actionEl] as const
      if (
        ro &&
        observed.length === nextObserved.length &&
        observed.every((el, idx) => el === nextObserved[idx])
      ) {
        return
      }
      disconnectObserver()
      ro = new ResizeObserver(evaluate)
      ro.observe(cardEl)
      ro.observe(chipsEl)
      ro.observe(actionEl)
      observed = nextObserved
    }

    onMounted(syncLayout)
    onUpdated(syncLayout)
    onUnmounted(disconnectObserver)

    return (): VNodeChild => {
      const isLight = mode.value === 'light'
      const border = isLight ? '#d0d7de' : '#3d444d'
      const divider = isLight ? 'rgba(208,215,222,0.75)' : 'rgba(61,68,77,0.75)'
      const actionNode = props.action ?? slots.action?.()
      const actionSummaryNode = props.actionSummary ?? slots.actionSummary?.()
      const hasAction = hasActionNode(actionNode)
      const chipsChildren = slots.default?.() ?? []

      const body: VNodeChild[] = hasAction
        ? stacked.value
          ? [
              h(
                'div',
                {
                  ref: chipsMeasureRef,
                  'data-mol-id': 'work-card-chips',
                  style: {
                    display: 'flex',
                    flexWrap: 'wrap',
                    alignItems: 'center',
                    gap: '4px 6px',
                    padding: '5px 6px',
                  },
                },
                chipsChildren,
              ),
              h(
                'div',
                {
                  'data-mol-id': 'work-card-action-row',
                  style: {
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: '8px',
                    padding: '5px 6px',
                    borderTop: `1px solid ${divider}`,
                  },
                },
                [
                  h(
                    'div',
                    { style: { minWidth: '0', flex: '1' } },
                    actionSummaryNode != null ? [actionSummaryNode] : [],
                  ),
                  h(
                    'div',
                    {
                      ref: actionMeasureRef,
                      style: { flexShrink: '0', display: 'inline-flex' },
                    },
                    [actionNode],
                  ),
                ],
              ),
            ]
          : [
              h(
                'div',
                {
                  style: {
                    display: 'flex',
                    flexWrap: 'nowrap',
                    alignItems: 'center',
                    gap: '6px',
                    padding: '6px',
                  },
                },
                [
                  h(
                    'div',
                    {
                      ref: chipsMeasureRef,
                      'data-mol-id': 'work-card-chips',
                      style: {
                        display: 'flex',
                        flexWrap: 'wrap',
                        alignItems: 'center',
                        gap: '6px',
                        minWidth: '0',
                      },
                    },
                    chipsChildren,
                  ),
                  h(
                    'div',
                    {
                      ref: actionMeasureRef,
                      style: { marginLeft: 'auto', flexShrink: '0', display: 'inline-flex' },
                    },
                    [actionNode],
                  ),
                ],
              ),
            ]
        : [
            h(
              'div',
              {
                style: {
                  display: 'flex',
                  flexWrap: 'wrap',
                  alignItems: 'center',
                  gap: '4px 6px',
                  padding: '6px',
                },
              },
              chipsChildren,
            ),
          ]

      return h(
        'div',
        {
          ref: cardRef,
          'data-mol-id': 'work-card',
          'data-stacked': stacked.value ? 'true' : undefined,
          style: {
            flexShrink: '0',
            position: 'relative',
            boxSizing: 'border-box',
            // Tucked 3px under the composer, which is drawn on top of it (matching 3px top radius).
            marginBottom: '-3px',
            paddingBottom: '3px',
            borderRadius: '3px 3px 0 0',
            border: `1px solid ${border}`,
            borderBottom: 'none',
            background: isLight ? '#f6f8fa' : 'rgba(255,255,255,0.04)',
          },
        },
        [...body, h('div', { ref: detailEl, style: { maxHeight: '220px', overflowY: 'auto' } })],
      )
    }
  },
})
