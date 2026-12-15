/**
 * Default-slot and children-prop support shared by the IDE components.
 *
 * @module
 */

import type { PropType, Slot, VNodeChild } from 'vue'

/** Vue runtime declaration for an optional renderable child. */
export const childrenProp = {
  type: [String, Number, Boolean, Array, Object] as PropType<VNodeChild>,
  default: undefined,
}

/**
 * Resolves the default slot or its prop equivalent during render.
 *
 * @param slot - The component's default slot.
 * @param children - Content supplied as a prop.
 * @returns The children in display order.
 */
export function content(slot: Slot | undefined, children: VNodeChild): VNodeChild[] {
  if (slot) return slot()
  return children == null ? [] : [children]
}
