/**
 * Browser guard: `@molecule/api-static-verify` is SERVER-ONLY.
 *
 * Evaluating a Node static verification package in a browser bundle is always an
 * import-graph mistake (filesystem APIs, process environment). Throwing here names
 * the package and the fix at the exact moment the client bundle evaluates it. jsdom
 * tests and SSR are unaffected: the throw requires browser globals AND the absence
 * of a Node runtime.
 */
const g = globalThis as {
  window?: unknown
  document?: unknown
  process?: { versions?: { node?: string } }
}
if (g.window !== undefined && g.document !== undefined && !g.process?.versions?.node) {
  throw new Error(
    '@molecule/api-static-verify is SERVER-ONLY: it was bundled into browser/client code. Import it only ' +
      'from Node build scripts, tests, or server code, never from client modules, and never ' +
      'polyfill Buffer/process to silence this.',
  )
}
export {}
