declare module 'core-js/actual/structured-clone.js' {
  /** Clones structured data using the selected runtime implementation. */
  export default function structuredClone<T>(value: T): T
}
