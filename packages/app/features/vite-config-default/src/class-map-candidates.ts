/**
 * Tells Tailwind every class the app's class-map calls produce.
 *
 * @remarks
 * Tailwind writes CSS only for class names it finds written out in the files it scans, and
 * `cm.sp('px', 4)` does not contain `px-4`. This plugin reads the app's calls with
 * `classesUsedIn` of `@molecule/app-ui-tailwind` and gives their classes to the stylesheet that
 * imports `tailwindcss`, before the Tailwind plugin compiles it: they are written to a small
 * stylesheet in the Vite cache, which that stylesheet is given to import.
 *
 * It reads the app's own source, and the compiled output of the `@molecule/*` packages the app
 * declares and of those they depend on. A call with a value the build cannot see stops the
 * build with the file, the line and what to write instead.
 *
 * Because this build knows the classes, it does not need the bond's list of every value a
 * primitive can return: a stylesheet that imports `@molecule/app-ui-tailwind/base.css` is given
 * `theme.css` instead, the same theme without that list. A build that does not read the calls
 * (PostCSS, the Tailwind CLI, a config of the app's own) loads `base.css` as it is.
 *
 * A dev server re-reads a file that changes and rewrites the small stylesheet, and Tailwind
 * rebuilds when a stylesheet it imports changes.
 *
 * It also tells that stylesheet to leave the app's declaration files (`.d.ts`) out of what Tailwind
 * scans. They hold types only, and Tailwind reads every word of a file it scans as a possible class:
 * an app colour an app declares for the type checker (`'bg-tertiary': true` in `src/app-colors.d.ts`)
 * is spelled like a class of another colour, and would get a rule of its own that nothing uses.
 * A Tailwind older than 4.1 cannot be told, and is left to scan them.
 *
 * @module
 */

import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, relative, sep } from 'node:path'
import process from 'node:process'
import { pathToFileURL } from 'node:url'

import type { Plugin, ResolvedConfig } from 'vite'

/** A file the calls may be written in. */
const SOURCE = /\.(?:[cm]?[jt]sx?|vue|svelte|html?)$/
/** A file whose template is read with its script: a class binding may name a member alone. */
const TEMPLATE = /\.(?:vue|svelte|html?)$/
/** A compiled file of a package, with its declarations beside it. */
const COMPILED = /\.[cm]?js$/
/** Directories that hold no app source. */
const SKIPPED = /^(?:node_modules|dist|build|coverage|\..*)$/
/** Files a build does not run: tests, declarations and configs. */
const NOT_RUN =
  /(?:^|[/\\.])(?:__tests__|__mocks__|__fixtures__|tests?|e2e|stories)[/\\.]|\.test\.|\.spec\.|\.stories\.|\.d\.ts$|\.config\./
/** The stylesheet that brings Tailwind in. */
const TAILWIND_ENTRY = /@(?:import\s+(['"])tailwindcss(?:\/[^'"]*)?\1|tailwind\s+utilities)/
/** A stylesheet as Vite names it, a preprocessor's included. */
const STYLESHEET = /\.css(?:\?.*)?$|&lang\.css/
/** Text every script that can call the class map has: its factory, or its type. */
const CALLS_CLASS_MAP = /getClassMap|UIClassMap/
/** The Tailwind Vite plugin's first part, which says the stylesheet is compiled in this build. */
const TAILWIND_VITE = '@tailwindcss/vite:scan'
/** The bond's `base.css` by its package name: the theme, and the list of every value a primitive can return. */
const BOND_BASE = /@import\s+(['"])@molecule\/app-ui-tailwind\/base\.css\1/g
/** The same theme without the list, which a build that reads the calls needs nothing from. */
const BOND_THEME = "@import '@molecule/app-ui-tailwind/theme.css'"
/** Classes per `@source` line, so the written stylesheet stays readable. */
const PER_LINE = 16

/** The path of a file as a message shows it. */
const shown = (base: string, file: string): string => relative(base, file).split(sep).join('/')
/** Where the Tailwind bond is installed, beside the other `@molecule` packages. */
const bondOf = (moleculeDir: string | null): string => join(moleculeDir ?? '', 'app-ui-tailwind')
/** Whether a file is one the plugin reads. */
const inScope = (file: string): boolean => SOURCE.test(file) && !NOT_RUN.test(file)

/** What {@link classMapCandidatesPlugin} reads. */
export interface ClassMapCandidatesOptions {
  /** Where the app resolves `@molecule/*` from: its `node_modules/@molecule`; `null` when it installs none. */
  readonly moleculeDir: string | null
  /** The `@molecule/*` packages the app's package.json declares. */
  readonly packages: readonly string[]
}

/** A place in a file the build reports, as an editor shows it. */
interface Problem {
  readonly file: string
  readonly line: number
  readonly column: number
  /** The call as written; empty for a use that could not be read. */
  readonly written: string
  /** What to write instead. */
  readonly fix: string
}

/** What one file's calls produced, kept until the file changes. */
interface Read {
  readonly stamp: string
  readonly classes: readonly string[]
  readonly problems: readonly Problem[]
}

/** What an app declares beside the theme, as its declaration files declare it for the type checker. */
interface AppNames {
  readonly colours?: ReadonlySet<string>
  readonly fonts?: ReadonlySet<string>
  readonly styles?: ReadonlySet<string>
}

/** The part of `@molecule/app-ui-tailwind` the plugin calls. */
interface Bond {
  readonly classMap: object
  readonly classesUsedIn: (
    file: string,
    text: string,
    options: {
      readonly typescript: object
      readonly classMap: object
      readonly declarations?: string
      readonly app?: AppNames
    },
  ) => {
    readonly classes: readonly string[]
    readonly unseen: readonly {
      readonly line: number
      readonly column: number
      readonly written: string
      readonly fix: string
    }[]
  }
  /** Reads what an app declares out of the text of its declaration files; absent in a bond published before it could. */
  readonly appNamesIn?: (texts: readonly string[]) => AppNames
}

/** The parser and the class map, loaded once from the app's own install. */
interface Reader {
  readonly typescript: object
  readonly bond: Bond
}

/**
 * What the files gave: the classes, the calls the build cannot see, the files to watch, and the
 * declaration files Tailwind must not scan.
 */
interface Collected {
  readonly classes: readonly string[]
  readonly problems: readonly Problem[]
  readonly watched: readonly string[]
  readonly declarations: readonly string[]
}

/** `size:mtime`, which changes whenever a file does. */
const stampOf = (file: string): string => {
  const stat = statSync(file)
  return `${stat.size}:${stat.mtimeMs}`
}

/** Every file under a directory that passes the test, with none from a skipped directory. */
function filesUnder(directory: string, accept: (file: string) => boolean): string[] {
  let entries
  try {
    entries = readdirSync(directory, { withFileTypes: true })
  } catch (_error) {
    // A directory that is not there gives no files.
    return []
  }
  return entries.flatMap((entry) => {
    const file = join(directory, entry.name)
    if (entry.isDirectory()) return SKIPPED.test(entry.name) ? [] : filesUnder(file, accept)
    return entry.isFile() && accept(file) ? [file] : []
  })
}

/** The `@molecule/*` packages to read: the declared ones and every one they name, as far as it is installed. */
function dependencyClosure(moleculeDir: string, declared: readonly string[]): string[] {
  const directories: string[] = []
  const seen = new Set<string>()
  const queue = [...declared]
  while (queue.length > 0) {
    const name = queue.shift()
    if (name === undefined || seen.has(name)) continue
    seen.add(name)
    const directory = join(moleculeDir, name.slice('@molecule/'.length))
    directories.push(directory)
    try {
      const manifest = JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8')) as {
        dependencies?: Record<string, string>
        peerDependencies?: Record<string, string>
      }
      for (const dependency of Object.keys({
        ...manifest.peerDependencies,
        ...manifest.dependencies,
      })) {
        if (dependency.startsWith('@molecule/')) queue.push(dependency)
      }
    } catch (_error) {
      // A package without a readable manifest has no dependencies to follow.
    }
  }
  return directories
}

/** A declaration file: types only, which no build runs and no scanner needs to read. */
const DECLARATION = /\.d\.ts$/

/**
 * Whether the Tailwind the app installs can be told to leave a file out of what it scans
 * (`@source not`, which Tailwind 4.1 brought).
 */
function tailwindExcludes(root: string): boolean {
  try {
    const manifest = JSON.parse(
      readFileSync(
        createRequire(join(root, 'package.json')).resolve('tailwindcss/package.json'),
        'utf8',
      ),
    ) as { version?: string }
    const [major, minor] = (manifest.version ?? '').split('.').map(Number)
    return major === 4 && minor >= 1
  } catch (_error) {
    // A Tailwind the app does not resolve from here is not told anything.
    return false
  }
}

/** The stylesheet that tells Tailwind the classes, and the files it must not scan. */
function sourcesheet(classes: readonly string[], excluded: readonly string[]): string {
  const lines: string[] = []
  for (let index = 0; index < classes.length; index += PER_LINE) {
    const text = classes
      .slice(index, index + PER_LINE)
      .map((className) => className.replace(/\\/g, '\\\\').replace(/"/g, '\\"'))
      .join(' ')
    lines.push(`@source inline("${text}");`)
  }
  for (const file of excluded)
    lines.push(`@source not "${file.split(sep).join('/').replace(/"/g, '\\"')}";`)
  return [
    "/* The classes of this app's class-map calls, and the files Tailwind must not scan. Written by @molecule/app-vite-config-default at each build; do not edit. */",
    ...lines,
    '',
  ].join('\n')
}

/** The message a stopped build shows. */
function message(problems: readonly Problem[]): string {
  const one = problems.length === 1
  const lines = [
    `[molecule] ${one ? 'A style call passes a value' : `${problems.length} style calls pass values`} the build cannot see, so ${one ? 'its class would' : 'their classes would'} have no CSS.`,
    '',
  ]
  for (const { file, line, column, written, fix } of problems) {
    lines.push(`  ${file}:${line}:${column}${written === '' ? '' : `  ${written}`}`)
    lines.push(`    ${fix}`, '')
  }
  return lines.join('\n').trimEnd()
}

/**
 * The Vite plugin that gives Tailwind the classes of the app's class-map calls.
 *
 * @param options - Where the app's `@molecule` packages are and which it declares.
 * @returns The plugin, placed before the framework's `tailwindcss()` plugin.
 */
export function classMapCandidatesPlugin(options: ClassMapCandidatesOptions): Plugin {
  let root = ''
  let packages: string[] = []
  let reader: Promise<Reader> | undefined
  // True when the app installs the Tailwind bond and a build, not a test run, is going.
  let running = false
  // True when the Tailwind Vite plugin compiles the stylesheet in this build.
  let compiled = false
  // True when the installed bond ships the theme without the list of every value a primitive can return.
  let themed = false
  // True when the installed Tailwind can be told to leave a file out of what it scans.
  let excluding = false
  // The stylesheet written for the app, and what it last said.
  let written = ''
  let sources = ''
  const read = new Map<string, Read>()
  const stylesheets = new Set<string>()

  const load = (directory: string): Promise<Reader> => {
    reader ??= (async () => {
      const loaded = (await import(
        pathToFileURL(join(bondOf(options.moleculeDir), 'dist', 'index.js')).href
      )) as Partial<Bond>
      // A bond published before it could read the calls has no `classesUsedIn`.
      if (typeof loaded.classesUsedIn !== 'function') {
        throw new Error(
          "[molecule] The installed @molecule/app-ui-tailwind is older than this build needs: it cannot say which classes the app's style calls produce. Update it: npm install @molecule/app-ui-tailwind@latest",
        )
      }
      const bond: Bond = {
        classMap: loaded.classMap ?? {},
        classesUsedIn: loaded.classesUsedIn,
        appNamesIn: loaded.appNamesIn,
      }
      let typescript: object
      try {
        typescript = createRequire(join(directory, 'package.json'))('typescript') as object
      } catch (error) {
        throw new Error(
          '[molecule] This app styles through the class map but does not install typescript, so the build cannot read which classes its calls produce. Install it: npm install --save-dev typescript',
          { cause: error },
        )
      }
      return { typescript, bond }
    })()
    return reader
  }

  /** Reads every file once, and again when it changes. */
  const collect = async (): Promise<Collected> => {
    const { typescript, bond } = await load(root)
    const classes = new Set<string>()
    const problems: Problem[] = []
    const watched = new Set<string>()
    // A declaration file holds types only, and Tailwind would read a name in it as a class: an app
    // colour an app declares there (`'bg-tertiary': true`) is spelled like a class of another colour.
    const declarations: string[] = []
    const declared: string[] = []
    for (const file of filesUnder(root, (path) => inScope(path) || DECLARATION.test(path))) {
      // Every app file is watched, so that a change in any of them makes the dev server read it again.
      watched.add(file)
      if (!DECLARATION.test(file)) continue
      declarations.push(file)
      try {
        declared.push(readFileSync(file, 'utf8'))
      } catch (_error) {
        // Gone or unreadable since it was listed: it declares nothing this time.
      }
    }
    // What the app declares for the type checker: a colour, a font family or a style a call does
    // not write out stands for the declared ones, and a style the app defines is known by them alone.
    const app = bond.appNamesIn?.(declared)
    // A file is read again when it changes, and when what the app declares changes under a call of it.
    const declaredStamp = createHash('sha256')
      .update(declared.join('\n'))
      .digest('hex')
      .slice(0, 12)
    const readOne = (file: string, shownAs: string, declarations?: string): void => {
      let stamp: string
      let text: string
      try {
        stamp = `${stampOf(file)}:${declaredStamp}`
        text = readFileSync(file, 'utf8')
      } catch (_error) {
        // Gone or unreadable since it was listed: nothing to read.
        return
      }
      // A component file's template may name a member the script never does, so it is always read.
      if (!TEMPLATE.test(file) && !CALLS_CLASS_MAP.test(text + (declarations ?? ''))) return
      let kept = read.get(file)
      if (kept?.stamp !== stamp) {
        const used = bond.classesUsedIn(file, text, {
          typescript,
          classMap: bond.classMap,
          declarations,
          app,
        })
        kept = {
          stamp,
          classes: used.classes,
          problems: used.unseen.map(({ line, column, written: call, fix }) => ({
            file: shownAs,
            line,
            column,
            written: call,
            fix,
          })),
        }
        read.set(file, kept)
      }
      for (const className of kept.classes) classes.add(className)
      problems.push(...kept.problems)
    }
    const store = dirname(options.moleculeDir ?? root)
    for (const directory of packages) {
      for (const file of filesUnder(join(directory, 'dist'), (path) => COMPILED.test(path))) {
        let declarations: string | undefined
        try {
          declarations = readFileSync(file.replace(COMPILED, '.d.ts'), 'utf8')
        } catch (_error) {
          // Compiled without declarations: the calls are read from the JavaScript alone.
        }
        readOne(file, shown(store, file), declarations)
      }
    }
    for (const file of filesUnder(root, (path) => inScope(path) && !DECLARATION.test(path)))
      readOne(file, shown(root, file))
    for (const file of read.keys()) {
      // A package file is watched only while it gives a class or a problem.
      if (!file.startsWith(root) && read.get(file)?.classes.length) watched.add(file)
    }
    return {
      classes: [...classes],
      problems,
      watched: [...watched],
      declarations: excluding ? declarations : [],
    }
  }

  /** Writes the stylesheet when its classes changed; Tailwind rebuilds when a stylesheet it imports changes. */
  const write = (
    file: string,
    classes: readonly string[],
    declarations: readonly string[],
  ): void => {
    const text = sourcesheet(classes, declarations)
    if (text === written) return
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, text)
    written = text
  }

  return {
    name: 'molecule:class-map-candidates',
    enforce: 'pre',

    configResolved(config: ResolvedConfig) {
      root = config.root
      // A test run builds no stylesheet.
      running = process.env.VITEST === undefined
      if (!running) return
      compiled = config.plugins.some((plugin) => plugin.name === TAILWIND_VITE)
      try {
        statSync(join(bondOf(options.moleculeDir), 'package.json'))
        packages = dependencyClosure(options.moleculeDir ?? '', options.packages)
      } catch (_error) {
        // The app installs no Tailwind bond: it has no class-map classes to give.
        running = false
        return
      }
      // One stylesheet per app: workspace installs share one cache directory.
      sources = join(
        config.cacheDir,
        'molecule',
        `class-map-${createHash('sha256').update(root).digest('hex').slice(0, 12)}.css`,
      )
      // The theme without the list ships with the bond that can read the calls.
      themed = existsSync(join(bondOf(options.moleculeDir), 'theme.css'))
      excluding = tailwindExcludes(root)
    },

    async transform(code, id) {
      if (!running || id.includes('/.vite/') || !STYLESHEET.test(id) || !TAILWIND_ENTRY.test(code))
        return
      const { classes, problems, watched, declarations } = await collect()
      if (problems.length > 0) throw new Error(message(problems))
      stylesheets.add(id)
      for (const file of watched) this.addWatchFile(file)
      // This build hands Tailwind the classes the app's calls return, so the bond's list of every
      // spacing step, size and weight would only add classes the app may never call.
      const entry = code
      if (themed && code.includes('@molecule/app-ui-tailwind/base.css')) {
        code = code.replace(BOND_BASE, BOND_THEME)
      }
      if (classes.length === 0 && declarations.length === 0)
        return code === entry ? undefined : { code, map: null }
      if (compiled) {
        write(sources, classes, declarations)
        // On the first line, so no line of the stylesheet moves.
        return { code: `@import "${sources.split(sep).join('/')}";${code}`, map: null }
      }
      // Another Tailwind pipeline compiles the stylesheet as it is handed: the classes go into it.
      return { code: `${code}\n${sourcesheet(classes, declarations)}`, map: null }
    },

    watchChange(id, change) {
      read.delete(id)
      // A file that appeared or disappeared was not, or is no longer, watched by the stylesheet:
      // the stylesheets are handed out again so the dev server reads the files once more.
      const { environment } = this
      // A dev environment has the module graph; a build environment does not.
      if (
        change.event === 'update' ||
        (!inScope(id) && !DECLARATION.test(id)) ||
        !environment ||
        !('moduleGraph' in environment)
      )
        return
      for (const stylesheet of stylesheets) {
        const module = environment.moduleGraph.getModuleById(stylesheet)
        if (module) environment.moduleGraph.invalidateModule(module, new Set(), Date.now(), true)
      }
      environment.hot.send({ type: 'full-reload' })
    },
  }
}
