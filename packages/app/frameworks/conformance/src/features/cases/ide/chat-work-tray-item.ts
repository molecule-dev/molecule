/**
 * `ChatWorkTrayItem` cases: composable work-tray child that portals into
 * `ChatPanel`'s `WorkCard` chip row when mounted inside a `ChatPanel` and
 * renders inline when mounted standalone.
 *
 * @module
 */

import type { FeatureComponentCases } from '../../spec.js'

/** `ChatWorkTrayItem`. */
export const chatWorkTrayItemCases: FeatureComponentCases = {
  component: 'ChatWorkTrayItem',
  cases: [
    {
      name: 'renders children inline outside a ChatPanel',
      children: [{ tag: 'button', attrs: { type: 'button' }, children: ['3 updates'] }],
    },
    {
      name: 'forwards className to the item wrapper',
      props: { className: 'updates-chip' },
      children: [{ tag: 'button', attrs: { type: 'button' }, children: ['1 security update'] }],
    },
  ],
}
