/**
 * Browser guard: `@molecule/api-static-site` is SERVER-ONLY.
 *
 * Evaluating a Node static site engine in a browser bundle is always an
 * import-graph mistake (filesystem APIs, HTTP server, process environment).
 * Throwing here names the package and the fix immediately when bundled into
 * client code. jsdom tests and SSR are unaffected: the throw requires browser
 * globals AND the absence of a Node runtime.
 *
 * @module
 */
const g = globalThis as {
  window?: unknown
  document?: unknown
  process?: { versions?: { node?: string } }
}
if (g.window !== undefined && g.document !== undefined && !g.process?.versions?.node) {
  throw new Error(
    '@molecule/api-static-site is SERVER-ONLY: it was bundled into browser/client code. Import it only ' +
      'from Node build scripts, dev servers, or tests, never from client modules, and never ' +
      'polyfill Buffer/process to silence this.',
  )
}
export {}
