/**
 * Vue leaderboard list container: header row (title + actions) above a stack
 * of rows.
 *
 * Vue counterpart of `@molecule/app-leaderboard-list-react`'s
 * `LeaderboardList` — the same props (React names), the same DOM for the same
 * input.
 *
 * @module
 */

import { defineComponent, h, isVNode, type VNode, type VNodeChild } from 'vue'

import { getClassMap, type UIClassMap } from '@molecule/app-ui'
import { toChildArray } from '@molecule/app-vue'

/**
 * Resolves a node-valued prop that may also arrive as a same-named slot: the
 * slot wins, and an absent pair contributes nothing.
 *
 * @param slot - The slot render function, when the caller passed the slot.
 * @param prop - The prop value, when the caller passed the prop.
 * @returns The nodes to render.
 */
const slotOrProp = (
  slot: (() => VNodeChild[]) | undefined,
  prop: VNodeChild | null | undefined,
): VNodeChild[] => {
  if (slot) return toChildArray(slot())
  return prop != null ? toChildArray(prop) : []
}

/**
 * Container above a stack of rows — header + actions + the list. Doesn't
 * itself render rank logic; pair with `<LeaderboardRow>` from
 * `@molecule/app-leaderboard-row-react` (or your own rows).
 *
 * The `emptyState` renders only when the default slot is empty; map your
 * entries directly (as in the example) so the empty case is detectable.
 *
 * @param props - Component props (see {@link LeaderboardListProps}).
 * @returns The leaderboard list component.
 */
export const LeaderboardList = defineComponent({
  name: 'LeaderboardList',
  props: {
    children: null,
    title: null,
    actions: null,
    emptyState: null,
    className: String,
  },
  setup(props, { slots }) {
    const cm = getClassMap()

    return (): VNode => {
      const titleNodes = slotOrProp(slots.title, props.title)
      const actionsNodes = slotOrProp(slots.actions, props.actions)
      const emptyStateNodes = slotOrProp(slots.emptyState, props.emptyState)
      // React's children array: a `v-for` arrives as one Fragment and a false `v-if` as a
      // Comment, so the slot result is flattened before it is counted.
      const childrenNodes = slotOrProp(slots.default, props.children)
      const childCount = childrenNodes.length

      const content: VNodeChild[] = []
      if (titleNodes.length > 0 || actionsNodes.length > 0) {
        const headerChildren: VNodeChild[] = []
        if (titleNodes.length > 0) {
          headerChildren.push(h(LeaderboardListTitle, { children: titleNodes }))
        }
        headerChildren.push(...actionsNodes)
        content.push(h(LeaderboardListHeader, { children: headerChildren }))
      }
      if (childCount === 0) content.push(...emptyStateNodes)
      else if (childrenNodes.some((node) => isVNode(node) && regions.has(node.type))) {
        content.push(...childrenNodes)
      } else {
        content.push(h(LeaderboardListBody, { children: childrenNodes }))
      }

      return h('div', { class: cm.cn(cm.stack(2), props.className) }, content)
    }
  },
})

/**
 * Renders a region whose default slot takes precedence over its children prop.
 * @param tag - The root HTML tag.
 * @param props - The region props.
 * @param slot - The region's default slot.
 * @param classes - The region's ClassMap classes.
 * @returns The region element.
 */
function renderRegion(
  tag: string,
  props: { children?: VNodeChild; className?: string; dataMolId?: string },
  slot: (() => VNodeChild[]) | undefined,
  classes?: (cm: UIClassMap) => string,
): VNode {
  const cm = getClassMap()
  return h(
    tag,
    { class: cm.cn(classes?.(cm), props.className), 'data-mol-id': props.dataMolId },
    slotOrProp(slot, props.children),
  )
}

/** Places leaderboard title and actions in a header row. */
export const LeaderboardListHeader = defineComponent({
  name: 'LeaderboardListHeader',
  props: { children: null, className: String, dataMolId: String },
  setup(props, { slots }) {
    return () =>
      renderRegion('header', props, slots.default, (cm) =>
        cm.flex({ align: 'center', justify: 'between', gap: 'sm' }),
      )
  },
})

/** Renders the leaderboard heading. */
export const LeaderboardListTitle = defineComponent({
  name: 'LeaderboardListTitle',
  props: { children: null, className: String, dataMolId: String },
  setup(props, { slots }) {
    return () =>
      renderRegion('h3', props, slots.default, (cm) =>
        cm.cn(cm.textSize('sm'), cm.fontWeight('semibold')),
      )
  },
})

/** Groups leaderboard controls inside a header. */
export const LeaderboardListActions = defineComponent({
  name: 'LeaderboardListActions',
  props: { children: null, className: String, dataMolId: String },
  setup(props, { slots }) {
    return () => renderRegion('div', props, slots.default)
  },
})

/** Stacks leaderboard rows. */
export const LeaderboardListBody = defineComponent({
  name: 'LeaderboardListBody',
  props: { children: null, className: String, dataMolId: String },
  setup(props, { slots }) {
    return () => renderRegion('div', props, slots.default, (cm) => cm.stack(1))
  },
})

/** Places caller-selected empty content in a composed leaderboard. */
export const LeaderboardListEmptyState = defineComponent({
  name: 'LeaderboardListEmptyState',
  props: { children: null, className: String, dataMolId: String },
  setup(props, { slots }) {
    return () => renderRegion('div', props, slots.default)
  },
})

const regions: ReadonlySet<unknown> = new Set([
  LeaderboardListHeader,
  LeaderboardListTitle,
  LeaderboardListActions,
  LeaderboardListBody,
  LeaderboardListEmptyState,
])
