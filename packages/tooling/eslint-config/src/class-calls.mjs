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
 * declaration does not compile. A font family and a style of the app's own are declared the same
 * way (`src/app-fonts.d.ts`, `src/app-styles.d.ts`) and read only then. The names are read by the
 * bond (`appNamesIn`), which the app's build reads them with too. A class naming a colour the app
 * defines, or a font family it uses, but has not declared is not read, and is named as undeclared
 * (`undeclaredColours`, `undeclaredFonts`), so the rule can say what to declare.
 *
 * The reading also says whether a class draws nothing on its own (`drawsNothing`): the switches of
 * Tailwind 3, `transform` and `filter`, which Tailwind 4 gives a rule that repeats variables
 * nothing sets. No call returns them, as there is nothing to draw, and the fix leaves them out.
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
 * The font families that class names use, which the workspace has not declared for the type
 * checker; `null` when there are none, or when nothing can say.
 *
 * @typedef {(tokens: string[]) => (string[] | null)} UndeclaredFonts
 */

/**
 * Whether the class map's composer returns a list of classes unchanged. Always `true` where no
 * merger is registered, as in an app that installs no styling bond.
 *
 * @typedef {(tokens: string[]) => boolean} ComposerKeeps
 */

/**
 * Whether a class draws nothing on its own, so no call returns it. `false` where nothing can say.
 *
 * @typedef {(token: string) => boolean} DrawsNothing
 */

/**
 * The workspace's class map as the rule reads it.
 *
 * @typedef {object} ClassCallReading
 * @property {ClassCallReader} classCallSource The call that returns one class, or `null`.
 * @property {UndeclaredColours} undeclaredColours The colours the tokens name that the app defines
 *   and has not declared in `src/app-colors.d.ts`.
 * @property {UndeclaredFonts} undeclaredFonts The font families the tokens name that the app has
 *   not declared in `src/app-fonts.d.ts`.
 * @property {ComposerKeeps} composerKeeps Whether the composer leaves a list as it stands.
 * @property {DrawsNothing} drawsNothing Whether a class draws nothing on its own.
 * @property {((tokens: string[]) => string[]) | undefined} foldClassPhrases The list with the
 *   classes a member returns as several of them (`cm.hideScrollbar()`) as the one text that stands
 *   for the call, where they all stand in it; `undefined` where the bond cannot say.
 */

/**
 * The classes a member returns as several of them, each list a text that stands for its call.
 *
 * @typedef {{ member: string, classes: string[], extra?: string[] }} ClassPhrase
 */

/**
 * What a workspace declares for the type checker.
 *
 * @typedef {object} DeclaredNames
 * @property {Set<string>} colours The colours, as `src/app-colors.d.ts` declares them.
 * @property {Set<string>} fonts The font families, as `src/app-fonts.d.ts` declares them.
 * @property {Set<string>} styles The styles of the app's own, as `src/app-styles.d.ts` declares them.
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
 * What a workspace declares for the type checker: the keys of every `AppColors`, `AppFonts` and
 * `AppStyles` interface under its `src`, as `src/app-colors.d.ts` and its siblings declare them.
 *
 * @param {URL} configUrl - The workspace's `eslint.config.js` URL (`import.meta.url`).
 * @param {object} bond - The bond the workspace installs, which reads them; a bond published before
 *   it could has no `appNamesIn`, and the colours alone are read here, as before.
 * @returns {DeclaredNames} The declared names, each an empty set where the workspace declares none.
 */
function declaredIn(configUrl, bond) {
  /**
   * The names by kind, each starting empty.
   *
   * @type {{ colours: Set<string>, fonts: Set<string>, styles: Set<string> }}
   */
  const names = { colours: new Set(), fonts: new Set(), styles: new Set() }
  const source = fileURLToPath(new URL('./src/', configUrl))
  if (!existsSync(source)) return names
  /** The text of every declaration file under a directory. */
  const texts = []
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
      } else if (entry.name.endsWith('.d.ts') && texts.length < MAX_DECLARATIONS)
        texts.push(readFileSync(full, 'utf8'))
    }
  }
  walk(source)
  if (typeof bond.appNamesIn === 'function') {
    const read = bond.appNamesIn(texts)
    for (const kind of ['colours', 'fonts', 'styles'])
      for (const name of read[kind] ?? []) names[kind].add(String(name))
    return names
  }
  // A bond that cannot read them: the colours, as the interface's `AppColors` declares them.
  for (const text of texts) {
    // A comment declares nothing: an example in one is no colour.
    const bare = text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
    for (const body of bare.matchAll(/\binterface\s+AppColors\b[^{]*\{([^}]*)\}/g))
      for (const key of body[1].matchAll(/(?:'([^']+)'|"([^"]+)"|([A-Za-z_$][\w$]*))\s*\??\s*:/g))
        names.colours.add(key[1] ?? key[2] ?? key[3])
  }
  return names
}

/**
 * The font family a class names, where it names one: the name after `font-`, the family between
 * the quotes of `font-['Inter']` (a family the app loads by name, with a space in the name written
 * as the underscore a class takes in place of one), or the name of the variable a class reads its
 * family from (`[font-family:var(--font-data)]`); `null` for any other class.
 *
 * @param {string} token - One class, with any conditions.
 * @returns {string | null} The family's name as the app declares it.
 */
function familyNameOf(token) {
  const rest = token.replace(/^(?:[\w-]+:)+/, '')
  const quoted = rest.match(/^font-\['([^'\\]+)'\]$/)?.[1]
  // A family in quotes is the app's, with each underscore a space of its name.
  if (quoted !== undefined) return quoted.replaceAll('_', ' ')
  return (
    rest.match(/^font-([a-z][a-z0-9-]*)$/)?.[1] ??
    rest.match(/^\[font-family:var\(--font-([\w-]+)\)\]$/)?.[1] ??
    null
  )
}

/**
 * A class that reads its family from the theme's variable for it, as the family's own class
 * writes it (`[font-family:var(--font-data)]` is `font-data`); any other class as it is.
 *
 * @param {string} token - One class, with any conditions.
 * @returns {string} The class to ask the class map about.
 */
const asFamilyClass = (token) =>
  token.replace(/^((?:[\w-]+:)*)\[font-family:var\(--font-([\w-]+)\)\]$/, '$1font-$2')

/**
 * The bond's reading, for one workspace.
 *
 * @param {{ classCallSource: (token: string, colours?: ReadonlySet<string>, same?: unknown, app?: object) => (string | null), COLOR_NAMES?: unknown, DRAWS_NOTHING?: unknown, foldClassPhrases?: unknown }} bond - The bond the workspace installs.
 * @param {Set<string> | null} defined - The colours the workspace's build defines.
 * @param {DeclaredNames} names - What the workspace declares in the files under its `src`.
 * @param {((tokens: string[]) => string) | null} compose - The class map's composer with its
 *   merger registered, or `null` where nothing merges.
 * @param {((written: string, emitted: string) => boolean) | null} same - Whether the workspace's
 *   build writes two class names as one rule; a class under another spelling (`flex-shrink-0`)
 *   is read only when it says so.
 * @returns {ClassCallReading} The reading.
 */
function forWorkspace(bond, defined, names, compose, same) {
  // What the bond's type names without the app's help: the theme's roles and the palette.
  const typed = new Set(Array.isArray(bond.COLOR_NAMES) ? bond.COLOR_NAMES.map(String) : [])
  // The app's colours, each defined in its stylesheet and declared for the type checker.
  const colours = new Set(defined ? [...names.colours].filter((name) => defined.has(name)) : [])
  // What the app declares beside the theme, for the bond to read a family or a style of the app's.
  const app = { colours, fonts: names.fonts, styles: names.styles }
  const nothing = new Set(Array.isArray(bond.DRAWS_NOTHING) ? bond.DRAWS_NOTHING.map(String) : [])
  return {
    classCallSource: (token) => bond.classCallSource(token, colours, same ?? undefined, app),
    // The classes a member returns as several of them are read where they all stand in a list.
    foldClassPhrases:
      typeof bond.foldClassPhrases === 'function'
        ? (tokens) => bond.foldClassPhrases(tokens)
        : undefined,
    undeclaredColours(tokens) {
      if (!defined) return null
      const missing = new Set()
      for (const token of tokens) {
        // The colour a class names is the tail of its name: `bg-accent`, `hover:text-on-accent`.
        const parts = token.split('-')
        for (let at = 1; at < parts.length; at++) {
          const name = parts.slice(at).join('-')
          if (!defined.has(name) || typed.has(name) || names.colours.has(name)) continue
          // The bond reads the class with that colour alone, so it is the colour the class names.
          if (bond.classCallSource(token, new Set([...colours, name]), same ?? undefined, app)) {
            missing.add(name)
            break
          }
        }
      }
      return missing.size ? [...missing] : null
    },
    undeclaredFonts(tokens) {
      const missing = new Set()
      for (const token of tokens) {
        const name = familyNameOf(token)
        // A family of the theme's, or one the app has declared, is read as the class stands.
        if (name === null || names.fonts.has(name)) continue
        // A class that reads its family from a variable is asked for as the family's own class.
        const family = asFamilyClass(token)
        // A weight (`font-bold`) is read as the class stands too, and so is any class the bond
        // reads without a family of the app's: it names none.
        if (bond.classCallSource(family, colours, same ?? undefined, app)) continue
        // The bond reads the class with that family alone, so it is the family the class names.
        if (
          bond.classCallSource(family, colours, same ?? undefined, {
            ...app,
            fonts: new Set([...names.fonts, name]),
          })
        )
          missing.add(name)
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
    drawsNothing: (token) => nothing.has(token),
  }
}

/**
 * Load the reader of the class map a workspace installs, bound to the colours its own build
 * defines and to what it declares.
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
          declaredIn(configUrl, bond),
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
