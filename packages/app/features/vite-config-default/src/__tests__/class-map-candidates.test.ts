/**
 * Tests for the plugin that gives Tailwind the classes of an app's class-map calls, each in a
 * real Vite build or on a real dev server: the classes are in the stylesheet, a call the build
 * cannot see stops the build, and a changed call reaches the dev server's stylesheet. The classes
 * a test expects are taken from the bond, which is the one place a class name is written.
 *
 * @module
 */

import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import process from 'node:process'

import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react'
import * as ts from 'typescript'
import { build, createServer, type InlineConfig, type ViteDevServer } from 'vite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { classesUsedIn, classMap } from '@molecule/app-ui-tailwind'

import { classMapCandidatesPlugin } from '../class-map-candidates.js'
import { createDefaultViteConfig } from '../config.js'

// A font family an app loads and a style it defines, as an app declares them for the type checker.
declare module '@molecule/app-ui' {
  interface AppFonts {
    Inter: true
    Roboto: true
  }
  interface AppStyles {
    'dot-grid': true
  }
}

const require = createRequire(import.meta.url)
/** The installed `@molecule` packages: the workspace's, beside the installed Vite. */
const moleculeDir = resolve(dirname(require.resolve('vite/package.json')), '..', '@molecule')
const branding = { APP_NAME: 'Fixture', APP_DESCRIPTION: 'Fixture app', BRAND_COLOR: '#123456' }
const fixtures: string[] = []
const servers: ViteDevServer[] = []
/** What an app's stylesheet brings in: Tailwind and the molecule theme. */
const stylesheet = "@import 'tailwindcss';\n@import '@molecule/app-ui-tailwind/base.css';\n"
const SETUP = "import { getClassMap } from '@molecule/app-ui'\nconst cm = getClassMap()\n"
const seen = `${SETUP}export const card = cm.cn(cm.surface, cm.opacity(40), cm.sp('p', 4))\n`
const unseen = `${SETUP}export const card = cm.cn(cm.surface, cm.opacity(40), cm.opacity(level))\n`
/** A step only the bond's list of every value a primitive can return gives: no call in the fixture names it. */
const listed = classMap.sp('p', 72)
/**
 * A declaration file of an app colour that is spelled like a class of another colour. Its name is
 * taken from the bond, so this file writes no class name of its own.
 */
const appColours = `declare module '@molecule/app-ui' {\n  interface AppColors {\n    '${classMap.bgColor('primary')}': true\n  }\n}\n`
/** A declaration file of an app, as its scaffold writes one. */
const declaring = (body: string): string =>
  `export {}\ndeclare module '@molecule/app-ui' {\n${body}}\n`
/** A card whose call takes a font family and a style's name it does not write out. */
const declared = `${SETUP}export const card = (family: string, name: string) =>
  getClassMap().cn(
    getClassMap().fontFamily(family as Parameters<typeof classMap.fontFamily>[0]),
    getClassMap().appStyle(name),
  )
`

/** The classes the bond reads in the fixture's card. */
const classesOf = (source: string): readonly string[] =>
  classesUsedIn('src/card.ts', source, { typescript: ts, classMap }).classes

/** The class names a stylesheet has a rule for. */
const classRules = (css: string): string[] =>
  [...css.matchAll(/\.((?:[\w-]|\\.)+)/g)].map((match) => (match[1] ?? '').replace(/\\(.)/g, '$1'))

/** The class names a stylesheet tells Tailwind in its `@source inline(…)` lines. */
const classSources = (css: string): string[] =>
  [...css.matchAll(/@source inline\("([^"]*)"\);/g)].flatMap((line) =>
    (line[1] ?? '').split(' ').map((name) => name.replace(/\\(.)/g, '$1')),
  )

/**
 * A small app whose stylesheet brings Tailwind in.
 *
 * @param files - The app's files beside the entry, the stylesheet and the card's classes.
 * @returns The app's directory.
 */
async function fixture(files: Record<string, string> = {}): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'class-map-candidates-'))
  fixtures.push(root)
  await symlink(resolve(moleculeDir, '..'), join(root, 'node_modules'), 'dir')
  for (const [name, content] of Object.entries({
    'package.json': '{"name":"candidates-fixture","private":true,"type":"module"}',
    'index.html':
      '<!doctype html>\n<html lang="en">\n  <head>\n    <meta charset="UTF-8" />\n    <title>Fixture</title>\n  </head>\n  <body>\n    <div id="app"></div>\n    <script type="module" src="/src/main.ts"></script>\n  </body>\n</html>\n',
    'src/main.ts':
      "import './index.css'\nimport { card } from './card'\ndocument.body.className = card\n",
    'src/index.css': stylesheet,
    'src/card.ts': seen,
    ...files,
  })) {
    await mkdir(dirname(join(root, name)), { recursive: true })
    await writeFile(join(root, name), content)
  }
  return root
}

/** The config of a real app, read from the app's own directory as its `vite.config.ts` is. */
function config(root: string, overrides: InlineConfig = {}): InlineConfig {
  const before = process.cwd()
  process.chdir(root)
  try {
    return {
      ...createDefaultViteConfig(branding),
      root,
      configFile: false,
      logLevel: 'silent',
      cacheDir: join(root, '.vite'),
      ...overrides,
    }
  } finally {
    process.chdir(before)
  }
}

/** The one stylesheet a build of the fixture writes. */
async function builtStylesheet(root: string): Promise<string> {
  const folder = join(root, 'dist/assets')
  const name = (await readdir(folder)).find((file) => file.endsWith('.css'))
  if (!name) throw new Error(`the build wrote no stylesheet into ${folder}`)
  return readFile(join(folder, name), 'utf8')
}

/** What a failed build said. */
const said = async (run: () => Promise<unknown>): Promise<string> => {
  const error = await run().then(
    () => undefined,
    (error: Error) => error,
  )
  expect(error).toBeInstanceOf(Error)
  return (error?.message ?? '')
    .split('\n')
    .filter((line) => !line.startsWith('    at '))
    .join('\n')
}

/** A dev server of the fixture, which sees a file change without a browser open. */
async function serve(root: string): Promise<ViteDevServer> {
  const server = await createServer(
    config(root, {
      // These tests only request `/src/index.css`; disable background dep pre-bundling
      // so Vite is not still crawling the symlinked workspace node_modules during rm(root).
      optimizeDeps: { noDiscovery: true, include: [] },
      server: { middlewareMode: true, hmr: false, watch: { usePolling: true, interval: 50 } },
    }),
  )
  servers.push(server)
  return server
}

/** What the dev server gives for the entry stylesheet now. */
const stylesheetOf = async (server: ViteDevServer): Promise<string> =>
  String((await server.environments.client.transformRequest('/src/index.css'))?.code)

/** The entry stylesheet once it has the text, or the last one it gave if it never does. */
async function settled(server: ViteDevServer, text: string): Promise<string> {
  let css = await stylesheetOf(server)
  // The server reads a change on its own; asking again is what a page's reload does.
  for (let tries = 0; tries < 100 && !css.includes(text); tries++) {
    await new Promise((done) => setTimeout(done, 100))
    css = await stylesheetOf(server)
  }
  return css
}

beforeEach(() => {
  // The plugin stands back in a test run; these tests are a build and a dev server.
  vi.stubEnv('VITEST', undefined)
})

afterEach(async () => {
  vi.unstubAllEnvs()
  await Promise.all(servers.splice(0).map((server) => server.close()))
  await Promise.all(
    fixtures
      .splice(0)
      .map((root) => rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })),
  )
})

describe("the classes of an app's class-map calls in a real build", () => {
  it('are in the stylesheet Tailwind writes', async () => {
    const root = await fixture()
    await build(config(root))
    const css = await builtStylesheet(root)
    expect(css).toContain(`.${classMap.opacity(40)}{opacity:.4}`)
    expect(classesOf(seen).filter((className) => !classRules(css).includes(className))).toEqual([])
    // A class no call names is not written.
    expect(classRules(css)).not.toContain(classMap.opacity(45))
  }, 20_000)

  it('come from a value the call does not write out, for every value the member takes', async () => {
    const card = `${SETUP}export const card = cm.cn(cm.cornerRadius(size), cm.when({ on: state }).textColor('primary'))\n`
    const root = await fixture({ 'src/card.ts': card })
    await build(config(root))
    const rules = classRules(await builtStylesheet(root))
    expect(classesOf(card).filter((className) => !rules.includes(className))).toEqual([])
    // The widest radius and every state `on` takes stand in for `size` and `state`.
    expect(rules).toContain(classMap.cornerRadius('3xl'))
    expect(rules.filter((name) => name.endsWith(':text-primary')).sort()).toEqual(
      ['hover', 'focus', 'focus-visible', 'focus-within', 'active', 'disabled', 'enabled', 'open']
        .map((state) => `${state}:text-primary`)
        .sort(),
    )
  })

  it('are written to one stylesheet per app, which names exactly them', async () => {
    const root = await fixture()
    await build(config(root))
    const folder = join(root, '.vite/molecule')
    const names = await readdir(folder)
    expect(names).toEqual([expect.stringMatching(/^class-map-[0-9a-f]{12}\.css$/)])
    expect(classSources(await readFile(join(folder, names[0] ?? ''), 'utf8')).sort()).toEqual(
      [...classesOf(seen)].sort(),
    )
  })

  it("give the stylesheet the bond's theme without its list of every value a primitive can return", async () => {
    const root = await fixture()
    await build(config(root))
    const rules = classRules(await builtStylesheet(root))
    // The theme is there, with every class the app's calls give.
    for (const className of classMap.surface.split(' ')) expect(rules).toContain(className)
    expect(rules).toContain(classMap.opacity(40))
    // A step only the list gives, which no call names, is not written.
    expect(rules).not.toContain(listed)
  })

  it('keep out of the stylesheet a class that a declaration file only mentions', async () => {
    // An app colour an app declares for the type checker is spelled like a class of another colour,
    // and Tailwind reads every word of a file it scans as a possible class.
    const root = await fixture({ 'src/app-colors.d.ts': `export {}\n${appColours}` })
    await build(config(root))
    const rules = classRules(await builtStylesheet(root))
    expect(rules).not.toContain(classMap.bgColor('primary'))
    // A class a call names is still written.
    expect(rules).toContain(classMap.opacity(40))
  })

  it('come from what the app declares for the type checker: a font family it loads, and a style it defines', async () => {
    const root = await fixture({
      'src/card.ts': declared,
      'src/app-fonts.d.ts': declaring('  interface AppFonts {\n    Inter: true\n  }\n'),
      'src/app-styles.d.ts': declaring("  interface AppStyles {\n    'dot-grid': true\n  }\n"),
    })
    await build(config(root))
    const folder = join(root, '.vite/molecule')
    const name = (await readdir(folder))[0]
    const told = classSources(await readFile(join(folder, name ?? ''), 'utf8'))
    // The family the app declares, beside each of the theme's the call may also name.
    expect(told).toContain(classMap.fontFamily('Inter'))
    expect(told).toContain(classMap.fontFamily('mono'))
    // A style the app defines is its own name.
    expect(told).toContain(classMap.appStyle('dot-grid'))
  })

  it('stop the build on a style the app has not declared, naming what to write', async () => {
    const root = await fixture({ 'src/card.ts': declared })
    const message = await said(() => build(config(root)))
    expect(message).toContain("for example appStyle('…')")
  })

  it('leave the base stylesheet in place when the stylesheet does not name it by its package name', async () => {
    const byPath = stylesheet.replace(
      '@molecule/app-ui-tailwind/base.css',
      '../node_modules/@molecule/app-ui-tailwind/base.css',
    )
    const root = await fixture({ 'src/index.css': byPath })
    await build(config(root))
    const rules = classRules(await builtStylesheet(root))
    expect(rules).toContain(listed)
    expect(rules).toContain(classMap.opacity(40))
  })

  it('stop the build on a call whose value it cannot see, naming the file, the line and the fix', async () => {
    const root = await fixture({ 'src/card.ts': unseen })
    const message = await said(() => build(config(root)))
    expect(message).toContain(
      '[molecule] A style call passes a value the build cannot see, so its class would have no CSS.',
    )
    // Line 3 of the card, where `cm.opacity(level)` starts.
    expect(message).toContain('src/card.ts:3:55  cm.opacity(level)')
    expect(message).toContain(
      'Write the value in the call, for example cm.opacity(50), or choose between a few values in the call.',
    )
  })

  it('are read from the compiled @molecule packages the app declares, and from those they depend on', async () => {
    const root = await fixture({
      'package.json':
        '{"name":"candidates-fixture","private":true,"type":"module","dependencies":{"@molecule/fake-feature":"1.0.0"}}',
      'src/main.ts':
        "import './index.css'\nimport { row } from '@molecule/fake-feature'\ndocument.body.className = row(6)\n",
    })
    const store = join(root, 'store/@molecule')
    await mkdir(store, { recursive: true })
    await symlink(resolve(moleculeDir, 'app-ui-tailwind'), join(store, 'app-ui-tailwind'), 'dir')
    for (const [name, manifest, compiled, declarations] of [
      [
        'fake-feature',
        '{"name":"@molecule/fake-feature","dependencies":{"@molecule/fake-inner":"1.0.0"}}',
        'import { getClassMap } from "@molecule/app-ui"\nimport { badge } from "@molecule/fake-inner"\nexport const row = (level) => getClassMap().cn(getClassMap().blur("sm"), badge(getClassMap()), getClassMap().sp("p", level))\n',
        'export declare const row: (level: number) => string;\n',
      ],
      [
        'fake-inner',
        '{"name":"@molecule/fake-inner"}',
        'import * as app_ui from "@molecule/app-ui";\nexport function badge(cm) {\n  return (0, app_ui.getClassMap)().cn(cm.opacity(45), cm.rotate(45));\n}\n',
        'import { UIClassMap } from "@molecule/app-ui";\nexport declare function badge(cm: UIClassMap): string;\n',
      ],
    ] as const) {
      await mkdir(join(store, name, 'dist'), { recursive: true })
      await writeFile(join(store, name, 'package.json'), manifest)
      await writeFile(join(store, name, 'dist/index.js'), compiled)
      await writeFile(join(store, name, 'dist/index.d.ts'), declarations)
    }
    await build(
      config(root, {
        plugins: [
          classMapCandidatesPlugin({ moleculeDir: store, packages: ['@molecule/fake-feature'] }),
          react(),
          tailwindcss(),
        ],
        resolve: {
          // The store is not where the fixture resolves packages from, so each points at its file.
          alias: {
            '@molecule/fake-feature': join(store, 'fake-feature/dist/index.js'),
            '@molecule/fake-inner': join(store, 'fake-inner/dist/index.js'),
          },
        },
      }),
    )
    const rules = classRules(await builtStylesheet(root))
    // The app itself names none of these.
    expect(rules).toContain(classMap.blur('sm'))
    expect(rules).toContain(classMap.opacity(45))
    expect(rules).toContain(classMap.rotate(45))
    // `level` is a parameter: the padding takes every step, the widest and the smallest too.
    expect(rules).toContain(classMap.sp('p', 96))
    expect(rules).toContain(classMap.sp('p', 0.5))
  })

  it('say nothing when the installed bond is older than the one that can read the calls', async () => {
    const root = await fixture()
    const store = join(root, 'old/@molecule/app-ui-tailwind')
    await mkdir(join(store, 'dist'), { recursive: true })
    await writeFile(
      join(store, 'package.json'),
      '{"name":"@molecule/app-ui-tailwind","version":"1.6.0"}',
    )
    await writeFile(join(store, 'dist/index.js'), 'export const classMap = {}\n')
    const message = await said(() =>
      build(
        config(root, {
          plugins: [
            classMapCandidatesPlugin({ moleculeDir: join(root, 'old/@molecule'), packages: [] }),
            react(),
            tailwindcss(),
          ],
        }),
      ),
    )
    expect(message).toContain(
      '[molecule] The installed @molecule/app-ui-tailwind is older than this build needs',
    )
  })

  it('are not given when the app installs no Tailwind bond, and the build goes on', async () => {
    const root = await fixture()
    await build(
      config(root, {
        plugins: [
          classMapCandidatesPlugin({ moleculeDir: null, packages: [] }),
          react(),
          tailwindcss(),
        ],
      }),
    )
    const rules = classRules(await builtStylesheet(root))
    expect(rules).not.toContain(classMap.opacity(40))
    // Nothing read the calls, so the stylesheet keeps the bond's list.
    expect(rules).toContain(listed)
  })

  it('go into the stylesheet itself when another pipeline, not the Tailwind Vite plugin, compiles it', async () => {
    const root = await fixture({
      'src/index.css': "@import '@molecule/app-ui-tailwind/base.css';\n@tailwind utilities;\n",
    })
    await build(
      config(root, { plugins: [classMapCandidatesPlugin({ moleculeDir, packages: [] })] }),
    )
    const css = await builtStylesheet(root)
    expect(classSources(css)).toEqual(expect.arrayContaining([...classesOf(seen)]))
    // The theme replaced the base stylesheet here too: no line of the bond's list is left.
    expect(css).not.toContain('@source inline("gap-')
  })

  it('are not read in a test run', async () => {
    vi.stubEnv('VITEST', 'true')
    const root = await fixture()
    await build(config(root))
    const rules = classRules(await builtStylesheet(root))
    expect(rules).not.toContain(classMap.opacity(40))
    expect(rules).toContain(listed)
  })
})

describe('a dev server', () => {
  it('gives the stylesheet again when a call in a file changes', async () => {
    const root = await fixture()
    const server = await serve(root)
    expect(classRules(await stylesheetOf(server))).toContain(classMap.opacity(40))
    await writeFile(join(root, 'src/card.ts'), seen.replace('cm.opacity(40)', 'cm.opacity(45)'))
    const css = await settled(server, `.${classMap.opacity(45)}`)
    expect(classRules(css)).toContain(classMap.opacity(45))
    expect(classRules(css)).not.toContain(classMap.opacity(40))
  }, 30_000)

  it('refuses the stylesheet while a call has a value it cannot see, and gives it again once fixed', async () => {
    const root = await fixture({ 'src/card.ts': unseen })
    const server = await serve(root)
    const refused = await stylesheetOf(server).then(
      () => '',
      (error: Error) => error.message,
    )
    expect(refused).toContain('src/card.ts:3:55  cm.opacity(level)')
    await writeFile(join(root, 'src/card.ts'), seen)
    expect(classRules(await settled(server, `.${classMap.opacity(40)}`))).toContain(
      classMap.opacity(40),
    )
  }, 30_000)

  it('reads the calls again when what the app declares changes', async () => {
    const card = `${SETUP}export const card = (family: string) =>
  getClassMap().fontFamily(family as Parameters<typeof classMap.fontFamily>[0])
`
    const root = await fixture({
      'src/card.ts': card,
      'src/app-fonts.d.ts': declaring('  interface AppFonts {\n    Inter: true\n  }\n'),
    })
    const server = await serve(root)
    // The stylesheet is asked for once, which is when the stylesheet written for the app is.
    await stylesheetOf(server)
    const folder = join(root, '.vite/molecule')
    const name = (await readdir(folder))[0] ?? ''
    /**
     * The class names the stylesheet written for the app tells Tailwind, once it has the one named
     * or for as long as the server takes to hand the stylesheet out again. Asking for the
     * stylesheet is what makes the server hand it out, as a page's reload does.
     */
    const toldSettled = async (className: string): Promise<string[]> => {
      let told = classSources(await readFile(join(folder, name), 'utf8'))
      for (let tries = 0; tries < 100 && !told.includes(className); tries++) {
        await new Promise((done) => setTimeout(done, 100))
        await stylesheetOf(server)
        told = classSources(await readFile(join(folder, name), 'utf8'))
      }
      return told
    }
    const before = await toldSettled(classMap.fontFamily('Inter'))
    expect(before).toContain(classMap.fontFamily('Inter'))
    expect(before).not.toContain(classMap.fontFamily('Roboto'))
    // A family added to what the app declares reaches the stylesheet without a call changing.
    await writeFile(
      join(root, 'src/app-fonts.d.ts'),
      declaring('  interface AppFonts {\n    Inter: true\n    Roboto: true\n  }\n'),
    )
    expect(await toldSettled(classMap.fontFamily('Roboto'))).toContain(
      classMap.fontFamily('Roboto'),
    )
  }, 30_000)

  it('leaves a declaration file out of what Tailwind scans once it has appeared', async () => {
    const root = await fixture()
    const server = await serve(root)
    // The stylesheet is compiled here, so what is left out shows as a rule that is not written.
    const mentioned = classMap.bgColor('primary')
    expect(classRules(await settled(server, `.${classMap.opacity(40)}`))).not.toContain(mentioned)
    await writeFile(join(root, 'src/app-colors.d.ts'), appColours)
    // A call changes beside it, so the stylesheet is handed out again with the new file read.
    await writeFile(join(root, 'src/card.ts'), seen.replace('cm.opacity(40)', 'cm.opacity(45)'))
    const rules = classRules(await settled(server, `.${classMap.opacity(45)}`))
    expect(rules).toContain(classMap.opacity(45))
    expect(rules).not.toContain(mentioned)
  }, 30_000)
})
