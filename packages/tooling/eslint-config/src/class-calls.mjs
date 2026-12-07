/**
 * The class map's own reading of a class into the call that returns it, loaded once for a lint run.
 *
 * `molecule-local/no-raw-class-names` reads it to name the call to write for a class written as
 * text, and to write it, so neither can disagree with what the workspace's own class map returns.
 * A pattern cannot do that: which call returns `flex` is the installed class map's answer.
 *
 * The Tailwind bond is loaded from the workspace being linted, never from this package: the way a
 * build loads it, from the `node_modules/@molecule` the workspace resolves its packages from. A
 * workspace whose bond is missing, not built yet, older than this reading, or not loadable in this
 * run gets no reader (`null`), and the rule names no call.
 *
 * @module
 */

import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL, URL } from 'node:url'

/** How far up from a workspace its `node_modules` is looked for (a workspace nested in a monorepo). */
const MAX_LEVELS = 8

/**
 * What a workspace's class map says about a class name.
 *
 * @typedef {(token: string) => (string | null)} ClassCallReader
 */

/**
 * Load the reader of the class map a workspace installs.
 *
 * @param {URL} configUrl - The workspace's `eslint.config.js` URL (`import.meta.url`).
 * @returns {Promise<ClassCallReader | null>} The reader, or `null` when the workspace has none
 *   that can say.
 */
export async function loadClassCallReader(configUrl) {
  let dir = fileURLToPath(new URL('.', configUrl))
  for (let level = 0; level < MAX_LEVELS; level++) {
    const entry = join(dir, 'node_modules', '@molecule', 'app-ui-tailwind', 'dist', 'index.js')
    if (existsSync(entry)) {
      try {
        const bond = await import(pathToFileURL(entry).href)
        return typeof bond.classCallSource === 'function' ? bond.classCallSource : null
      } catch (_error) {
        // A bond this run cannot load says nothing; the rule reports without naming a call.
        return null
      }
    }
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return null
}
