/**
 * Console warnings for configuration and delivery problems.
 *
 * The bond warns through `console.warn` directly, not the app logger: a
 * logger transport that forwards warnings to error tracking would otherwise
 * turn one delivery failure into a report loop.
 *
 * @module
 */

/**
 * Describes a caught value for a warning without throwing.
 *
 * @param error - Any caught value.
 * @returns The error's message, or its string form.
 */
export const errorMessage = (error: unknown): string => {
  try {
    if (error instanceof Error) return error.message || error.name
    return String(error)
  } catch (_describeError) {
    // A value whose toString throws.
    return 'unknown error'
  }
}

/**
 * Creates a warner that prints each distinct key's message at most once.
 *
 * @returns A function that prints `message` the first time `key` is seen.
 */
export const createWarnOnce = (): ((key: string, message: string) => void) => {
  const warned = new Set<string>()
  return (key, message) => {
    if (warned.has(key)) return
    warned.add(key)
    console.warn(message)
  }
}
