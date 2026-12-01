import { getContext, setContext } from 'svelte'

const fieldScope = Symbol('FormField')

/** Provides the FormField that owns one rendered control, when present. */
export function provideFieldControl(isControl: (element: Element) => boolean): void {
  setContext(fieldScope, isControl)
}

/** Reads the enclosing field's current control so a bare field may retain its name as an id. */
export function enclosingFieldControl(): ((element: Element) => boolean) | undefined {
  return getContext(fieldScope)
}
