/**
 * The Tailwind oracle of one workspace: its own Tailwind build, loaded once, answering which class
 * names that build turns into CSS.
 *
 * `molecule-local/no-raw-class-names` reads it to tell a Tailwind class (`flex`, `bg-surface`,
 * `md:hover:bg-error/50`) from a class name the app or a library defines in its own stylesheet
 * (`chart-tooltip`, `ql-editor`). Only the former ties the app to Tailwind, and guessing the
 * difference from a pattern gets it wrong in both directions: Tailwind decides, so the answer is
 * Tailwind's.
 *
 * Tailwind 4 is loaded from the workspace being linted, never from this package: the workspace's
 * own version and its own theme are the ones that build its CSS. A workspace without Tailwind 4
 * gets no oracle (`null`), and one with Tailwind 3 or NativeWind gets `{ strict: true }`, which has
 * no CSS cascade to load.
 *
 * @module
 */

import { readdirSync, readFileSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL, URL } from 'node:url'

/** Folders a stylesheet that Tailwind builds is never placed in. */
const SKIPPED_DIRS = new Set([
  'node_modules',
  'dist',
  'build',
  'coverage',
  'public',
  '.svelte-kit',
  '.nuxt',
  '.next',
  '.output',
  '.astro',
  '.vercel',
  '.netlify',
])

/** A stylesheet that starts a Tailwind build: Tailwind 4's import, or Tailwind 3's directives. */
const TAILWIND_ENTRY =
  /@import\s+['"]tailwind(?:css)?(?:\/[^'"]*)?['"]|@tailwind\s+(?:base|components|utilities)\s*;/

/** The most stylesheets one workspace is read for; an app has one to a few. */
const MAX_STYLESHEETS = 12

/**
 * What a workspace's Tailwind build says about class names.
 *
 * @typedef {object} TailwindOracle
 * @property {string[]} sources The stylesheets the answer comes from, absolute.
 * @property {(token: string) => boolean} isClass Whether Tailwind turns this class name into CSS.
 * @property {(fragment: string) => boolean} isUtilityPrefix Whether a text fragment is the start of
 *   a Tailwind class or a variant (`p-` before `${n}`, `hover:` before a state), so a template
 *   literal builds a class name.
 * @property {() => Set<string>} colourNames The colours the build defines: every name that `bg-`,
 *   `text-` and `fill-` all take, the theme's own and the ones the app's stylesheet adds.
 */

/**
 * Read the workspace manifest next to a config URL, or `null` where there is none.
 *
 * @param {URL} configUrl - The workspace's `eslint.config.js` URL.
 * @returns {Record<string, unknown> | null} The parsed `package.json`.
 */
function readManifest(configUrl) {
  try {
    return JSON.parse(readFileSync(new URL('./package.json', configUrl), 'utf8'))
  } catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  }
}

/**
 * The stylesheets of a workspace that start a Tailwind build, shallowest first.
 *
 * @param {string} root - The workspace directory.
 * @returns {string[]} Absolute paths of the stylesheets that import Tailwind.
 */
function findStylesheets(root) {
  const found = []
  const walk = (dir, depth) => {
    if (depth > 5 || found.length >= MAX_STYLESHEETS) return
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch (_error) {
      // Unreadable or removed while walking: the stylesheets already found still stand.
      return
    }
    for (const entry of entries) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        if (!entry.name.startsWith('.') && !SKIPPED_DIRS.has(entry.name)) walk(full, depth + 1)
      } else if (entry.name.endsWith('.css') && !found.includes(full)) {
        let css
        try {
          if (statSync(full).size > 512 * 1024) continue
          css = readFileSync(full, 'utf8')
        } catch (_error) {
          // Unreadable or removed while walking: it cannot be an entry stylesheet.
          continue
        }
        if (TAILWIND_ENTRY.test(css)) found.push(full)
        if (found.length >= MAX_STYLESHEETS) return
      }
    }
  }
  walk(root, 0)
  return found.sort((a, b) => a.split('/').length - b.split('/').length)
}

/**
 * Build one oracle over stylesheets that are already read.
 *
 * @param {{ css: string, base: string, source: string }[]} stylesheets - Each stylesheet's text,
 *   the directory its imports resolve from, and its path for the report.
 * @param {string} resolveFrom - A path module resolution starts at, for `@tailwindcss/node`.
 * @returns {Promise<TailwindOracle>} The oracle.
 */
export async function tailwindOracleForStylesheets(stylesheets, resolveFrom) {
  const require = createRequire(resolveFrom)
  const { __unstable__loadDesignSystem: loadDesignSystem } = await import(
    pathToFileURL(require.resolve('@tailwindcss/node')).href
  )
  const systems = []
  for (const { css, base, source } of stylesheets) {
    try {
      systems.push(await loadDesignSystem(css, { base }))
    } catch (error) {
      throw new Error(
        `The Tailwind build could not be read from ${source}, so raw Tailwind classes cannot be told from other class names: ${error.message}`,
        { cause: error },
      )
    }
  }

  const valid = new Map()
  let prefixes = null
  let colours = null
  const loadPrefixes = () => {
    if (prefixes) return
    prefixes = { classes: new Set(), variants: new Set() }
    for (const system of systems) {
      for (const entry of system.getClassList())
        prefixes.classes.add(typeof entry === 'string' ? entry : entry[0])
      for (const variant of system.getVariants()) prefixes.variants.add(variant.name)
    }
    // Every dash prefix of every class the build enumerates: `p`, `min`, `min-w`, `gap`, …
    for (const name of prefixes.classes) {
      const segments = name.split('-')
      for (let i = 1; i < segments.length; i++)
        prefixes.classes.add(segments.slice(0, i).join('-') + '-')
    }
  }

  return {
    sources: stylesheets.map(({ source }) => source),
    isClass(token) {
      if (!token || /\s/.test(token)) return false
      if (valid.has(token)) return valid.get(token)
      let answer = false
      for (const system of systems) {
        try {
          if (system.candidatesToCss([token])[0] !== null) {
            answer = true
            break
          }
        } catch (_error) {
          // A candidate Tailwind refuses to parse is not a class it turns into CSS.
        }
      }
      valid.set(token, answer)
      return answer
    },
    isUtilityPrefix(fragment) {
      if (!fragment) return false
      loadPrefixes()
      const cut = fragment.replace(/\[$/, '')
      if (!/^[a-z]/.test(cut)) return false
      if (cut.endsWith(':')) {
        const name = cut.slice(0, -1)
        return (
          prefixes.variants.has(name) ||
          [...prefixes.variants].some((v) => name.startsWith(`${v}-`))
        )
      }
      return prefixes.classes.has(cut)
    },
    colourNames() {
      if (colours) return colours
      loadPrefixes()
      colours = new Set()
      // A colour is a name three utilities of their own take. `bg-center` and `text-center` are
      // two, `fill-center` is no class, so `center` is no colour.
      for (const name of prefixes.classes) {
        const colour = /^bg-([a-z][a-z0-9-]*[a-z0-9])$/.exec(name)?.[1]
        if (
          colour &&
          prefixes.classes.has(`text-${colour}`) &&
          prefixes.classes.has(`fill-${colour}`)
        )
          colours.add(colour)
      }
      return colours
    },
  }
}

/**
 * Load the Tailwind oracle of the workspace a config URL belongs to.
 *
 * @param {URL} configUrl - The workspace's `eslint.config.js` URL (`import.meta.url`).
 * @param {URL} [resolveFrom] - Where module resolution starts; defaults to the workspace, so an
 *   install higher up an app monorepo is found the same way Node finds it.
 * @returns {Promise<TailwindOracle | { strict: true } | null>} The oracle; `{ strict: true }` for a
 *   workspace on Tailwind 3 or NativeWind; `null` for a workspace with no Tailwind at all.
 */
export async function loadTailwindOracle(configUrl, resolveFrom = configUrl) {
  const workspace = fileURLToPath(new URL('.', configUrl))
  const require = createRequire(resolveFrom)
  let hasTailwind4 = true
  try {
    require.resolve('@tailwindcss/node')
  } catch (_error) {
    // Not installed where this workspace resolves packages: there is no Tailwind 4 build to read.
    hasTailwind4 = false
  }
  if (!hasTailwind4) {
    const manifest = readManifest(configUrl)
    const declared = ['dependencies', 'devDependencies', 'peerDependencies'].some((section) =>
      Object.keys(manifest?.[section] ?? {}).some(
        (name) =>
          name === 'tailwindcss' || name === 'nativewind' || name.startsWith('@tailwindcss/'),
      ),
    )
    return declared ? { strict: true } : null
  }
  const sources = findStylesheets(workspace)
  const stylesheets = sources.length
    ? sources.map((source) => ({
        css: readFileSync(source, 'utf8'),
        base: dirname(source),
        source,
      }))
    : // Tailwind is installed and no stylesheet starts a build: stock Tailwind still decides what a
      // class is, and imports resolve from the workspace.
      [
        {
          css: '@import "tailwindcss";',
          base: workspace,
          source: join(workspace, '(no stylesheet imports Tailwind)'),
        },
      ]
  return tailwindOracleForStylesheets(stylesheets, resolveFrom)
}
