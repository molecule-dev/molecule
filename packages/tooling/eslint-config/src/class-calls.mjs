/**
 * The class map's own reading of a class into the call that returns it, loaded once for a lint run
 * and bound to the colours of the workspace being linted.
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
 * A colour the app adds to its theme (`bg-accent`, where its stylesheet defines `--color-accent`)
 * is read only when the app has declared that colour for the type checker in
 * `src/app-colors.d.ts` (`interface AppColors { accent: true }`): the call written without the
 * declaration does not compile. A class naming a colour the app defines but has not declared is
 * not read, and is named as undeclared (`undeclaredColours`), so the rule can say what to declare.
 *
 * The reading also says whether the class map's composer leaves a list as it stands
 * (`composerKeeps`). The Tailwind styling bond registers a class merger at startup that drops an
 * earlier class a later one conflicts with (`pt-6` before `p-4`), so a list an element shows as it
 * stands must not be written as the composer's arguments where the composer would change it.
 *
 * @module
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL, URL } from 'node:url'

/** How far up from a workspace its `node_modules` is looked for (a workspace nested in a monorepo). */
const MAX_LEVELS = 8

/** The most declaration files a workspace's `src` is read for. */
const MAX_DECLARATIONS = 200

/**
 * What a workspace's class map says about a class name.
 *
 * @typedef {(token: string) => (string | null)} ClassCallReader
 */

/**
 * The colours that class names use, which the workspace defines but has not declared for the type
 * checker; `null` when there are none, or when nothing can say.
 *
 * @typedef {(tokens: string[]) => (string[] | null)} UndeclaredColours
 */

/**
 * Whether the class map's composer returns a list of classes unchanged. Always `true` where no
 * merger is registered, as in an app that installs no styling bond.
 *
 * @typedef {(tokens: string[]) => boolean} ComposerKeeps
 */

/**
 * The workspace's class map as the rule reads it.
 *
 * @typedef {object} ClassCallReading
 * @property {ClassCallReader} classCallSource The call that returns one class, or `null`.
 * @property {UndeclaredColours} undeclaredColours The colours the tokens name that the app defines
 *   and has not declared in `src/app-colors.d.ts`.
 * @property {ComposerKeeps} composerKeeps Whether the composer leaves a list as it stands.
 */

/**
 * Whether the workspace's Tailwind build writes two class names as one rule; `null` where it
 * cannot say (`{ strict: true }`, or no build).
 *
 * @param {object | { strict: true } | null} tailwind - The workspace's Tailwind build, as
 *   `tailwind.mjs` loaded it.
 * @returns {((written: string, emitted: string) => boolean) | null} The build's answer.
 */
const sameRuleOf = (tailwind) =>
  typeof tailwind?.sameRule === 'function' ? tailwind.sameRule : null

/** The workspace's Tailwind build, as `tailwind.mjs` loads it; `{ strict: true }` cannot be read. */
const colourListOf = (tailwind) =>
  typeof tailwind?.colourNames === 'function' ? tailwind.colourNames() : null

/**
 * The class map's composer as the workspace's startup leaves it: `cn` with the class merger its
 * Tailwind styling bond registers (`@molecule/app-styling-tailwind`, beside the class map).
 *
 * @param {{ classMap?: { cn?: unknown } }} bond - The bond the workspace installs.
 * @param {string} entry - The bond's built entry, where the styling bond is looked for beside it.
 * @returns {Promise<((tokens: string[]) => string) | null>} The composer, or `null` when the
 *   workspace has none that merges (no styling bond, or no composer on the map).
 */
async function composerOf(bond, entry) {
  try {
    const styling = await import(
      pathToFileURL(
        join(dirname(dirname(dirname(entry))), 'app-styling-tailwind', 'dist', 'index.js'),
      ).href
    )
    if (typeof styling.registerTailwindClassMerger !== 'function') return null
    // Registered before each composing: the merger is the styling bond's, whatever a workspace
    // linted before this one in the same run left.
    return (tokens) => {
      styling.registerTailwindClassMerger()
      return bond.classMap.cn(...tokens)
    }
  } catch (_error) {
    // No styling bond beside the class map: nothing registers a merger, and `cn` only joins.
    return null
  }
}

/**
 * The colours a workspace declares for the type checker: the keys of every `AppColors` interface
 * under its `src`, as `src/app-colors.d.ts` declares them.
 *
 * @param {URL} configUrl - The workspace's `eslint.config.js` URL (`import.meta.url`).
 * @returns {Set<string>} The declared colour names.
 */
function declaredColours(configUrl) {
  const declared = new Set()
  const source = fileURLToPath(new URL('./src/', configUrl))
  if (!existsSync(source)) return declared
  /** Read every declaration file under a directory. */
  const walk = (dir) => {
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch (_error) {
      return
    }
    for (const entry of entries) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        if (!entry.name.startsWith('.') && entry.name !== 'node_modules') walk(full)
      } else if (entry.name.endsWith('.d.ts') && declared.size < MAX_DECLARATIONS) {
        // A comment declares nothing: an example in one is no colour.
        const text = readFileSync(full, 'utf8')
          .replace(/\/\*[\s\S]*?\*\//g, '')
          .replace(/^\s*\/\/.*$/gm, '')
        for (const body of text.matchAll(/\binterface\s+AppColors\b[^{]*\{([^}]*)\}/g))
          for (const key of body[1].matchAll(
            /(?:'([^']+)'|"([^"]+)"|([A-Za-z_$][\w$]*))\s*\??\s*:/g,
          ))
            declared.add(key[1] ?? key[2] ?? key[3])
      }
    }
  }
  walk(source)
  return declared
}

/**
 * The bond's reading, for one workspace.
 *
 * @param {{ classCallSource: (token: string, colours?: ReadonlySet<string>) => (string | null), COLOR_NAMES?: unknown }} bond - The bond the workspace installs.
 * @param {Set<string> | null} defined - The colours the workspace's build defines.
 * @param {Set<string>} declared - The colours the workspace declares in `src/app-colors.d.ts`.
 * @param {((tokens: string[]) => string) | null} compose - The class map's composer with its
 *   merger registered, or `null` where nothing merges.
 * @param {((written: string, emitted: string) => boolean) | null} same - Whether the workspace's
 *   build writes two class names as one rule; a class under another spelling (`flex-shrink-0`)
 *   is read only when it says so.
 * @returns {ClassCallReading} The reading.
 */
function forWorkspace(bond, defined, declared, compose, same) {
  // What the bond's type names without the app's help: the theme's roles and the palette.
  const typed = new Set(Array.isArray(bond.COLOR_NAMES) ? bond.COLOR_NAMES.map(String) : [])
  // The app's colours, each defined in its stylesheet and declared for the type checker.
  const colours = new Set(defined ? [...declared].filter((name) => defined.has(name)) : [])
  return {
    classCallSource: (token) => bond.classCallSource(token, colours, same ?? undefined),
    undeclaredColours(tokens) {
      if (!defined) return null
      const missing = new Set()
      for (const token of tokens) {
        // The colour a class names is the tail of its name: `bg-accent`, `hover:text-on-accent`.
        const parts = token.split('-')
        for (let at = 1; at < parts.length; at++) {
          const name = parts.slice(at).join('-')
          if (!defined.has(name) || typed.has(name) || declared.has(name)) continue
          // The bond reads the class with that colour alone, so it is the colour the class names.
          if (bond.classCallSource(token, new Set([...colours, name]))) {
            missing.add(name)
            break
          }
        }
      }
      return missing.size ? [...missing] : null
    },
    composerKeeps(tokens) {
      if (!compose) return true
      try {
        return compose(tokens) === tokens.join(' ')
      } catch (_error) {
        // A list the composer cannot take is not known to survive it.
        return false
      }
    },
  }
}

/**
 * Load the reader of the class map a workspace installs, bound to the colours its own build
 * defines and it has declared.
 *
 * @param {URL} configUrl - The workspace's `eslint.config.js` URL (`import.meta.url`).
 * @param {object | { strict: true } | null} [tailwind] - The workspace's Tailwind build, as
 *   `loadTailwindOracle` loaded it; the colours are read from it, and whether two spellings of a
 *   class are one rule.
 * @returns {Promise<ClassCallReading | null>} The reading, or `null` when the workspace has no
 *   bond that can say.
 */
export async function loadClassCallReader(configUrl, tailwind = null) {
  let dir = fileURLToPath(new URL('.', configUrl))
  for (let level = 0; level < MAX_LEVELS; level++) {
    const entry = join(dir, 'node_modules', '@molecule', 'app-ui-tailwind', 'dist', 'index.js')
    if (existsSync(entry)) {
      try {
        const bond = await import(pathToFileURL(entry).href)
        if (typeof bond.classCallSource !== 'function') return null
        const compose =
          typeof bond.classMap?.cn === 'function' ? await composerOf(bond, entry) : null
        return forWorkspace(
          bond,
          colourListOf(tailwind),
          declaredColours(configUrl),
          compose,
          sameRuleOf(tailwind),
        )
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
