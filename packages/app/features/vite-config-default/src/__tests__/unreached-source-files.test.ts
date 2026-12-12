import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

import tailwind from '@tailwindcss/vite'
import { build, createBuilder, createLogger, type InlineConfig, type PluginOption } from 'vite'
import { afterEach, describe, expect, it } from 'vitest'

import { rootRelativeAssetsPlugin } from '../root-relative-assets.js'

/** This package's own node_modules, where each fixture site is written. */
const MODULES = join(import.meta.dirname, '../../node_modules')

const roots: string[] = []
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

async function buildSite(
  files: Record<string, string>,
  mode: 'client' | 'prerender' | 'environments' = 'client',
  plugins: PluginOption[] = [],
): Promise<string[]> {
  // The site lives under this package, never the system temp directory: a fixture stylesheet's
  // `@import 'tailwindcss'` resolves by walking up from the file, and under /tmp (CI, the release's
  // grouped runner) no node_modules is reachable.
  await mkdir(MODULES, { recursive: true })
  const root = await mkdtemp(join(MODULES, '.source-graph-'))
  roots.push(root)
  for (const [name, contents] of Object.entries(files)) {
    const file = join(root, name)
    await mkdir(dirname(file), { recursive: true })
    await writeFile(file, contents)
  }
  const diagnostics: string[] = []
  const logger = createLogger('silent')
  logger.warn = (message) => diagnostics.push(message)
  const config: InlineConfig = {
    root,
    configFile: false,
    customLogger: logger,
    plugins: [...plugins, rootRelativeAssetsPlugin({ prerender: mode === 'prerender' })],
    build: { minify: false },
  }
  const ssr = { ssr: join(root, 'src/document.ts'), outDir: 'server' }
  if (mode === 'environments') {
    const builder = await createBuilder({
      ...config,
      environments: { ssr: { build: ssr } },
      builder: {
        async buildApp(app) {
          await app.build(app.environments.ssr)
          await app.build(app.environments.client)
        },
      },
    })
    await builder.buildApp()
  } else {
    await build(config)
    if (mode === 'prerender') await build({ ...config, build: { ...config.build, ...ssr } })
  }
  return diagnostics.filter((line) => line.includes('[molecule:unreached-source]'))
}

const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"/>'
const workshop = {
  'index.html':
    '<link rel="stylesheet" href="/src/linked.css"><img src="/src/mark.svg"><script type="module" src="/src/main.ts"></script>',
  'src/main.ts': `import './styles.css'
    console.log(import.meta.glob('./locales/*.json'))
    document.addEventListener('click', () => import('./pages/session'))
    new Worker(new URL('./worker.ts', import.meta.url))
  `,
  'src/styles.css':
    "@import './palette.css'; @font-face { font-family: notes; src: url('./notes.woff2'); }",
  'src/palette.css': "body { background: url('./paper.svg') }",
  'src/notes.woff2': 'font',
  'src/paper.svg': svg,
  'src/mark.svg': svg,
  'src/linked.css': 'main { margin: auto }',
  'src/locales/en.json': '{"book":"Book"}',
  'src/pages/session.ts': 'document.body.append("Workshop session")',
  'src/worker.ts': "import './queue'",
  'src/queue.ts': 'console.log("workshop queue")',
  'src/schema.d.ts': 'declare const flag: boolean',
  'src/locales/types.ts': 'export type Locale = Record<string, string>',
  'src/entry.test.ts': 'throw new Error("not an app entry")',
  'src/__fixtures__/orphan.json': '{}',
  'src/tool.config.ts': 'throw new Error("not an app entry")',
  'public/unlinked.svg': svg,
}

describe('unreached app source', () => {
  it('names stylesheet, component, font, image and locale files outside the production graph', async () => {
    const warnings = await buildSite({
      ...workshop,
      'src/extra.css': 'body { color: navy }',
      'src/extra.woff2': 'font',
      'src/extra.svg': svg,
      'src/pages/Extra.tsx': 'export const title = "extra"',
      'src/messages/de.json': '{"book":"Buchen"}',
    })
    expect(warnings.map((line) => line.match(/"src\/[^"]+"/)?.[0])).toEqual([
      '"src/extra.css"',
      '"src/extra.svg"',
      '"src/extra.woff2"',
      '"src/messages/de.json"',
      '"src/pages/Extra.tsx"',
    ])
    expect(warnings.every((line) => line.includes('src/main.ts'))).toBe(true)
  })

  it('stays silent for real HTML, CSS, dynamic route, locale, worker and test inputs', async () => {
    expect(await buildSite(workshop)).toEqual([])
  })

  it('ignores hidden tool metadata while reporting a detached module beside it', async () => {
    const warnings = await buildSite({
      ...workshop,
      'src/resources/.generator-state.json': '{}',
      'src/resources/detached.ts': 'export const detached = true',
    })
    expect(warnings.map((line) => line.match(/"src\/[^"]+"/)?.[0])).toEqual([
      '"src/resources/detached.ts"',
    ])
  })

  it('names the hooks of an unimported generated client and never offers to remove it', async () => {
    const warnings = await buildSite({
      ...workshop,
      'src/resources/replies.ts': `/**
 * Replies on the app's shared query cache, as api/contract.ts declares them.
 *
 * Generated by mlcl from the API contract. This module is the supported client for these routes.
 */
export function useReplies(ticket: string) { return ticket }
export const useCreateReply = (ticket: string) => ticket
export function replyKey(ticket: string) { return ticket }
`,
      'src/resources/notes.ts':
        '/** Hand-written notes helper. */\nexport function useNotes() { return 1 }\n',
    })
    expect(warnings).toHaveLength(2)
    const generated = warnings.find((line) => line.includes('"src/resources/replies.ts"'))!
    expect(generated).toContain('the client mlcl generated')
    expect(generated).toContain('(useReplies, useCreateReply)')
    expect(generated).toContain('keep the file')
    expect(generated).not.toContain('remove it')
    const handWritten = warnings.find((line) => line.includes('"src/resources/notes.ts"'))!
    expect(handWritten).toContain('or remove it')
  })

  it('counts CSS inlined by Tailwind and explicitly inlined URLs', async () => {
    const warnings = await buildSite(
      {
        'index.html': '<script type="module" src="/src/main.ts"></script>',
        'src/main.ts': "import './styles.css'",
        'src/styles.css': "@import 'tailwindcss';\n@import './theme/entry.css';",
        'src/theme/entry.css': "@import './layout.css';",
        'src/theme/layout.css': "img { width: 1rem; background: url('./paper.svg?inline') }",
        'src/theme/paper.svg': svg,
      },
      'client',
      [tailwind({ optimize: false })],
    )
    expect(warnings).toEqual([])
  })

  it.each(['prerender', 'environments'] as const)(
    'checks the union of server and browser graphs for %s',
    async (mode) => {
      const warnings = await buildSite(
        {
          ...workshop,
          'src/document.ts': "import './render'",
          'src/render.ts': 'console.log("server-rendered session")',
          'src/unused.ts': 'export const unused = true',
        },
        mode,
      )
      expect(warnings).toHaveLength(1)
      expect(warnings[0]).toContain('"src/unused.ts"')
    },
  )

  it('does not flag test-only helper modules in src/ imported by unit or e2e tests', async () => {
    const warnings = await buildSite({
      ...workshop,
      'src/offline/test-helpers.ts':
        "export { makeClock } from './fake-clock.js'\nexport const resetDb = () => {}\n",
      'src/offline/fake-clock.ts': 'export const makeClock = () => 0\n',
      'src/offline/__tests__/sync.test.ts':
        "import {\n  makeClock,\n  resetDb,\n} from '../test-helpers.js'\nconsole.log(makeClock(), resetDb)\n",
      'src/e2e-bridge.ts': 'export const seedFixture = () => true\n',
      'e2e/offline.spec.ts':
        "import { seedFixture } from '../src/e2e-bridge'\nconsole.log(seedFixture())\n",
      'src/offline/truly-dead.ts': 'export const orphan = 42\n',
    })
    expect(warnings.map((line) => line.match(/"src\/[^"]+"/)?.[0])).toEqual([
      '"src/offline/truly-dead.ts"',
    ])
  })
})
