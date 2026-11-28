/**
 * The current canvas activity. Each gesture or field edit claims the activity
 * until its owner releases it. A termination can consume the activity once.
 */
export interface CanvasInteraction<T> {
  /** The activity currently being edited. */
  readonly active: T | undefined
  /** Claims an idle interaction and returns whether it was acquired. */
  begin(value: T): boolean
  /** Releases and returns the current activity, if any. */
  take(): T | undefined
}

/**
 * Create an owner for a single editing interaction.
 *
 * @returns A per-surface or per-editor activity owner.
 */
export function createCanvasInteraction<T>(): CanvasInteraction<T> {
  let active: T | undefined
  return {
    get active() {
      return active
    },
    begin(value) {
      if (active !== undefined) return false
      active = value
      return true
    },
    take() {
      const finished = active
      active = undefined
      return finished
    },
  }
}
