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
 * @property {(token: string) => string | null} ruleOf The CSS the build gives one class, with its
 *   selector; `null` when it gives none.
 * @property {(written: string, emitted: string) => boolean} sameRule Whether two class names are
 *   spellings of one rule: the build gives them the same CSS, their own names aside, and a value
 *   written as its percent or its fraction counted the same.
 */

/**
 * The pattern that finds a class's name where a stylesheet writes it in a selector, escaped the
 * way a selector escapes it (`hover\:flex`, `p-2\.5`, `\31 \/2`).
 *
 * @param {string} token - The class name.
 * @returns {RegExp} The pattern, for every occurrence.
 */
function selectorNameOf(token) {
  const part = (char, index) => {
    if (/[\w-]/.test(char) && !(index === 0 && /\d/.test(char)))
      return char.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    // A character a selector writes escaped: as itself after a backslash, or as its code.
    const own = char.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    return `(?:\\\\[0-9a-f]+ |\\\\${own}|${own})`
  }
  return new RegExp([...token].map(part).join(''), 'g')
}

/**
 * A rule's CSS with the class it is written for taken out of its selector, to compare two
 * spellings of one rule; `null` where no selector names the class.
 *
 * @remarks
 * Only a class in a selector is taken out, which is a name after a dot. A declaration can say the
 * same name (`font-headline` is `font-family: var(--font-headline)`), and that is the rule's own
 * text: left alone, it is the same on both sides.
 *
 * @param {string} css - The CSS of one class.
 * @param {string} token - The class name.
 * @returns {string | null} The CSS with the class name in place of each selector's, or `null`.
 */
function withoutClassName(css, token) {
  const inSelector = new RegExp(`(?<=\\.)${selectorNameOf(token).source}`, 'g')
  const bare = css.replace(inSelector, '&')
  return bare === css ? null : alike(bare)
}

/**
 * The text outside its quoted parts, as `transform` writes it; the quoted parts are left as they
 * are, so a value that says `0px` or `color-mix` is not taken for a length or a colour.
 *
 * @param {string} css - A rule's CSS.
 * @param {(text: string) => string} transform - What writes the text outside quotes.
 * @returns {string} The CSS with each part outside quotes transformed.
 */
function outsideQuotes(css, transform) {
  let at = 0
  let out = ''
  for (const match of css.matchAll(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g)) {
    out += transform(css.slice(at, match.index)) + match[0]
    at = match.index + match[0].length
  }
  return out + transform(css.slice(at))
}

/**
 * Every colour mixed towards transparent in a rule's text, as mixed in no space in particular:
 * `color-mix(in oklab, X 10%, transparent)` and `color-mix(in srgb,X 10%,transparent)` are both
 * `color-mix(in *,X 10%,transparent)`.
 *
 * @remarks
 * A colour mixed towards transparent keeps its own colour at that share of its opacity, whatever
 * space it is mixed in: the interpolation is of premultiplied values. A mix towards any other
 * colour depends on the space, and is left as it is.
 *
 * @param {string} css - A rule's text outside quotes.
 * @returns {string} The text with each mix towards transparent written the one way.
 */
function oneMixSpace(css) {
  const at = css.indexOf('color-mix(')
  if (at === -1) return css
  const open = at + 'color-mix('.length
  let depth = 1
  let close = open
  for (; close < css.length && depth > 0; close++) {
    if (css[close] === '(') depth++
    else if (css[close] === ')') depth--
  }
  if (depth !== 0) return css.slice(0, open) + oneMixSpace(css.slice(open))
  const inner = oneMixSpace(css.slice(open, close - 1))
  const mix = inner.match(/^in\s+[\w-]+\s*,\s*(.*?)\s+([\d.]+)%\s*,\s*transparent$/)
  const written = mix ? `in *,${mix[1]} ${mix[2]}%,transparent` : inner
  return `${css.slice(0, at)}color-mix(${written})${oneMixSpace(css.slice(close))}`
}

/**
 * A rule's CSS with two ways of writing one value written the same:
 *   - a share of opacity as its fraction (`opacity: 7%` is `opacity: 0.07`);
 *   - a value the build negates through a calculation (`calc(6deg * -1)` is `-6deg`);
 *   - a length of zero with its unit and without (`0px 12px` is `0 12px`);
 *   - a colour mixed towards transparent in one space and in another;
 *   - a number with a zero that changes nothing (`--tw-leading: 1.0` is `1`);
 *   - a filter's share as a number and as its percent (`grayscale(0.3)` is `grayscale(30%)`);
 *   - a colour written `rgb(` and `rgba(` (`rgb(0,0,0,0.04)` is `rgba(0,0,0,0.04)`);
 *   - the whitespace after a comma (`minmax(0, 1fr)` is `minmax(0,1fr)`);
 *   - a string in double quotes and in single ones (`content: ""` is `content: ''`).
 *
 * @remarks
 * Each of those is one value by what CSS defines, not by what a build happens to output: a share
 * given to a filter is a number where 1 is the whole, or the same as a percent; `rgb()` and
 * `rgba()` are one function under two names; whitespace after a comma separates values and nothing
 * else. Chromium 156 was asked too (2026-12-08): each pair computes to the same style, and renders
 * the same pixels, while a share one percent off, or an alpha one hundredth off, does not.
 *
 * @param {string} css - The CSS of one class.
 * @returns {string} The CSS with each of those values as the other writes it.
 */
function alike(css) {
  const numbers = outsideQuotes(css, (text) =>
    oneMixSpace(text)
      .replace(/opacity:\s*([\d.]+)%/g, (_, percent) => `opacity: ${Number(percent) / 100}`)
      .replace(/calc\((-?[\d.]+[a-z%]*) \* -1\)/g, (_, value) => `-${value}`)
      .replace(/\b0px\b/g, '0')
      .replace(/(?<![\w.])(-?\d+\.\d+)(?![\d.])(?=\s*[;,)\s]|$)/g, (_, number) =>
        String(Number(number)),
      )
      .replace(/\brgb\(/g, 'rgba(')
      .replace(
        /\b(grayscale|brightness|contrast|invert|sepia|saturate|opacity)\((\d*\.?\d+)\)/g,
        (_, name, number) => `${name}(${Number((Number(number) * 100).toFixed(4))}%)`,
      )
      .replace(/,\s+/g, ','),
  )
  // What the first step left in quotes is each string: one in double quotes is written as it is
  // in single ones, where a single quote inside is escaped.
  return numbers.replace(
    /"((?:\\.|[^"\\])*)"/g,
    (_, inner) => `'${inner.replace(/\\"/g, '"').replace(/(?<!\\)'/g, "\\'")}'`,
  )
}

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

  const rules = new Map()
  let prefixes = null
  let colours = null
  /** The CSS the build gives one class, read once; `null` when it gives none. */
  const ruleOf = (token) => {
    if (rules.has(token)) return rules.get(token)
    let css = null
    for (const system of systems) {
      try {
        const out = system.candidatesToCss([token])[0]
        if (out !== null) {
          css = out
          break
        }
      } catch (_error) {
        // A candidate Tailwind refuses to parse is not a class it turns into CSS.
      }
    }
    rules.set(token, css)
    return css
  }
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
      return ruleOf(token) !== null
    },
    ruleOf,
    sameRule(written, emitted) {
      if (written === emitted) return true
      const one = ruleOf(written)
      const other = ruleOf(emitted)
      if (!one || !other) return false
      const first = withoutClassName(one, written)
      return first !== null && first === withoutClassName(other, emitted)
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
  const manifest = readManifest(configUrl)
  const declared = ['dependencies', 'devDependencies', 'peerDependencies'].some((section) =>
    Object.keys(manifest?.[section] ?? {}).some(
      (name) =>
        name === 'tailwindcss' ||
        name === 'nativewind' ||
        name.startsWith('@tailwindcss/') ||
        name.startsWith('@molecule/app-ui-tailwind'),
    ),
  )
  const sources = findStylesheets(workspace)
  // A workspace that neither declares Tailwind/NativeWind nor imports it in a stylesheet has no
  // Tailwind build of its own, even when a sibling workspace in the same monorepo hoisted
  // `@tailwindcss/node` into a parent `node_modules/`.
  if (!declared && sources.length === 0) return null

  const require = createRequire(resolveFrom)
  let hasTailwind4 = true
  try {
    require.resolve('@tailwindcss/node')
  } catch (_error) {
    // Not installed where this workspace resolves packages: there is no Tailwind 4 build to read.
    hasTailwind4 = false
  }
  if (!hasTailwind4) {
    return declared ? { strict: true } : null
  }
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
