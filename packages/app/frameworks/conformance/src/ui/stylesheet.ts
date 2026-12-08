/**
 * The active {@link StyleBond}'s real stylesheet in the test document.
 *
 * Every case renders with whichever {@link StyleBond} is active (Tailwind by
 * default, or any other web bond such as {@link plainCssStyleBond}), so the CSS
 * an app ships for those classes comes from that bond's own stylesheet builder.
 * The normalizer reads `display` and `white-space` through it to decide which
 * whitespace draws (none between flex items, a space between inline elements in
 * a paragraph).
 *
 * The stylesheet is attached to the document only while a snapshot is being
 * normalized, and only once a whitespace decision needs it: components never
 * see it. (jsdom returns unresolved computed values, such as a unitless
 * `line-height`, where a browser returns pixels, so a component that measures
 * itself would behave unlike a browser.)
 *
 * jsdom ignores rules inside `@layer`, so the layers are unwrapped in their
 * declared order (theme, base, components, utilities), which keeps the
 * precedence the layers gave them.
 *
 * @module
 */

import postcss from 'postcss'

import { getStyleBond } from './environment.js'
import type { StyleBond } from './style-bond.js'

type StylesheetBuilder = (candidates: readonly string[]) => string

let loadedBond: StyleBond | undefined
let loading: Promise<StylesheetBuilder> | undefined
let builder: StylesheetBuilder | undefined
const built = new Set<string>()
let css = ''

/**
 * Compiles or loads the reference stylesheet for the given (or active)
 * {@link StyleBond}. Await it before the first {@link referenceStyles} (the
 * case runner does). Switching to a different bond automatically resets the
 * cached candidate set.
 *
 * @param bond - Optional {@link StyleBond} (defaults to {@link getStyleBond}).
 * @returns Resolves when the stylesheet builder is ready.
 */
export async function loadReferenceStylesheet(bond: StyleBond = getStyleBond()): Promise<void> {
  if (loadedBond !== bond) {
    loadedBond = bond
    loading = bond.loadStylesheet()
    builder = undefined
    built.clear()
    css = ''
  }
  builder = await loading!
}

/**
 * Unwraps `@layer` blocks (and drops layer order statements) so jsdom's
 * cascade sees the rules.
 *
 * @param source - Compiled CSS.
 * @returns The same rules without layers, in order.
 */
export function unwrapLayers(source: string): string {
  const root = postcss.parse(source)
  root.walkAtRules('layer', (rule) => {
    if (rule.nodes) rule.replaceWith(rule.nodes)
    else rule.remove()
  })
  return root.toString()
}

/** Computed style under the reference stylesheet, for one normalization. */
export interface ReferenceStyles {
  /**
   * Computed style of a connected element with the reference stylesheet
   * attached (attaching it on the first call).
   */
  computedStyle: (el: Element) => CSSStyleDeclaration | undefined
  /** Removes the stylesheet again, if a call attached it. */
  detach: () => void
}

/**
 * Opens a computed-style scope over the document: the reference stylesheet,
 * covering every class the document uses at that moment, is attached on the
 * first {@link ReferenceStyles.computedStyle} call and removed by
 * {@link ReferenceStyles.detach}.
 *
 * @param doc - The test document.
 * @returns The scope.
 */
export function referenceStyles(doc: Document): ReferenceStyles {
  let attached: HTMLStyleElement | undefined
  return {
    computedStyle: (el) => {
      if (!attached) {
        attached = doc.createElement('style')
        attached.setAttribute('data-parity-reference-stylesheet', '')
        attached.textContent = currentCss(doc)
        doc.head.append(attached)
      }
      return doc.defaultView?.getComputedStyle(el)
    },
    detach: () => {
      attached?.remove()
      attached = undefined
    },
  }
}

const currentCss = (doc: Document): string => {
  if (!builder) {
    throw new Error('framework-conformance: await loadReferenceStylesheet() first')
  }
  let added = false
  for (const el of Array.from(doc.querySelectorAll('[class]'))) {
    for (const token of Array.from(el.classList)) {
      if (!built.has(token)) {
        built.add(token)
        added = true
      }
    }
  }
  // The first build carries the base reset and theme even before any class is used.
  if (added || !css) css = unwrapLayers(builder([...built]))
  return css
}
