/**
 * Shared remark plugin and anchor component helpers for `@molecule/app-markdown-react-markdown`.
 * Kept free of `react-dom/server` so component-only entries stay browser-lean.
 *
 * @module
 */

import type { Components } from 'react-markdown'

import type { TreeNode } from './tree.js'

/**
 * remark plugin that turns soft line breaks (`\n` inside a paragraph) into
 * hard `<br>` breaks. Splits each text node on `\n`, inserting `break` nodes.
 * Runs after `remark-gfm`, so GFM block structures (tables, lists) are already
 * parsed and are left untouched.
 *
 * @returns A remark transformer.
 */
export function remarkHardBreaks(): (tree: TreeNode) => void {
  const walk = (node: TreeNode): void => {
    if (!Array.isArray(node.children)) {
      return
    }
    const next: TreeNode[] = []
    for (const child of node.children) {
      if (child.type === 'text' && typeof child.value === 'string' && child.value.includes('\n')) {
        const parts = child.value.split('\n')
        parts.forEach((part, index) => {
          if (index > 0) {
            next.push({ type: 'break' })
          }
          if (part) {
            next.push({ type: 'text', value: part })
          }
        })
      } else {
        walk(child)
        next.push(child)
      }
    }
    node.children = next
  }
  return (tree) => walk(tree)
}

/**
 * An anchor override that applies a `target` (and, for `_blank`, a safe
 * `rel`). Destructures react-markdown's `node` extra-prop out so it never
 * leaks into the DOM as a `node="[object Object]"` attribute.
 *
 * @param target - The link target to apply.
 * @returns A react-markdown anchor component.
 */
function makeLinkComponent(target: '_blank' | '_self'): Components['a'] {
  const rel = target === '_blank' ? 'noopener noreferrer' : undefined
  const Anchor: Components['a'] = ({ node: _node, ...props }) => (
    <a {...props} target={target} rel={rel} />
  )
  return Anchor
}

/**
 * Builds the merged `Components` map: the built-in link-target override (only
 * when a non-default target is requested), then the provider config overrides,
 * then per-call option overrides (later entries win).
 *
 * @param linkTarget - The anchor target.
 * @param configComponents - Provider-level component overrides.
 * @param optionComponents - Per-call component overrides (core options).
 * @returns The merged components map (or `undefined` when empty).
 */
export function buildComponents(
  linkTarget: '_blank' | '_self',
  configComponents: Components | undefined,
  optionComponents: Components | undefined,
): Components | undefined {
  const merged: Components = {
    ...(linkTarget === '_blank' ? { a: makeLinkComponent(linkTarget) } : {}),
    ...configComponents,
    ...optionComponents,
  }
  return Object.keys(merged).length > 0 ? merged : undefined
}
