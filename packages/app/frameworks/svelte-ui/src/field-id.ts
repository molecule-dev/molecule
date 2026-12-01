import { getContext, setContext } from 'svelte'

const fieldScope = Symbol('FormField')

/** Enclosing FormField context shared with a Molecule control it owns. */
export interface EnclosingField {
  /** Whether this FormField owns the given rendered control element. */
  isControl: (element: Element) => boolean
  /** The FormField's current error or hint element id, if any. */
  describedBy: () => string | undefined
  /** Whether the FormField currently has an error. */
  invalid: () => boolean
  /** Marks a Molecule control element as reading field state from context instead of DOM attributes. */
  manage: (element: Element) => () => void
}

/** Provides the enclosing FormField context to descendants. */
export function provideFieldControl(field: EnclosingField): void {
  setContext(fieldScope, field)
}

/** Reads the enclosing FormField context, when present. */
export function enclosingFieldControl(): EnclosingField | undefined {
  return getContext(fieldScope)
}

/**
 * Svelte action that registers a Molecule control element with its enclosing FormField.
 *
 * @param node - The rendered native control element.
 * @param field - The enclosing FormField context, if any.
 * @returns Action cleanup handle.
 */
export function registerFieldControl(
  node: Element,
  field: EnclosingField | undefined,
): { destroy: () => void } {
  const release = field?.manage(node)
  return {
    destroy() {
      release?.()
    },
  }
}

/**
 * Joins unique non-empty description ids into an `aria-describedby` attribute value.
 *
 * @param tokens - Caller, field, and control description strings or ids.
 * @returns Space-separated unique ids, or `undefined` when empty.
 */
export function joinDescribedBy(...tokens: Array<string | undefined>): string | undefined {
  const ids = new Set<string>()
  for (const token of tokens) {
    if (!token) continue
    for (const id of token.split(/\s+/)) {
      if (id) ids.add(id)
    }
  }
  return ids.size > 0 ? [...ids].join(' ') : undefined
}
