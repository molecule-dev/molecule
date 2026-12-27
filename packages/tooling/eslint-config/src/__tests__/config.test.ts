import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'

import { ESLint } from 'eslint'
import { afterAll, describe, expect, it } from 'vitest'

import { loadClassCallReader } from '../class-calls.mjs'
import { moleculeEslintConfig } from '../config.mjs'
import { type LintProject, lintProject } from './project.js'

const require = createRequire(import.meta.url)

const projects: LintProject[] = []
afterAll(() => Promise.all(projects.map((project) => project.remove())))
const project = async (...args: Parameters<typeof lintProject>): Promise<LintProject> => {
  const created = await lintProject(...args)
  projects.push(created)
  return created
}
const ruleIds = (messages: { ruleId: string | null }[]): (string | null)[] =>
  messages.map((message) => message.ruleId)

const reactApp = { dependencies: { react: '19.2.0' } }
const api = { dependencies: { '@molecule/api-resource-user': '1.0.0', express: '5.1.0' } }

describe('the switches a workspace manifest decides', () => {
  it("applies React's hook rules where React is a dependency, and only there", async () => {
    expect(await (await project(reactApp)).severity('react-hooks/rules-of-hooks', 'src/a.ts')).toBe(
      2,
    )
    expect(await (await project(api)).severity('react-hooks/rules-of-hooks', 'src/a.ts')).toBe(0)
    const vue = await project({ dependencies: { vue: '3.5.0' } })
    expect(await vue.severity('react-hooks/rules-of-hooks', 'src/useCart.ts')).toBe(0)
  })

  it('checks optional guards in an api workspace, and nowhere else', async () => {
    const rule = 'molecule-local/no-unanswered-optional-guard'
    expect(await (await project(api)).severity(rule, 'src/routes.ts')).toBe(2)
    expect(await (await project(reactApp)).severity(rule, 'src/routes.ts')).toBeUndefined()
  })

  it('turns on the query-cache rules with @molecule/app-query-react', async () => {
    const rule = 'molecule-local/fetch-hooks-use-the-query-cache'
    const app = await project({
      dependencies: { ...reactApp.dependencies, '@molecule/app-query-react': '1.0.0' },
    })
    expect(await app.severity(rule, 'src/hooks.ts')).toBe(2)
    expect(await (await project(reactApp)).severity(rule, 'src/hooks.ts')).toBeUndefined()
  })

  it('turns on the URL-selection rules with the React Router bond', async () => {
    const rule = 'molecule-local/url-selections-declare-access'
    const app = await project({
      dependencies: { ...reactApp.dependencies, '@molecule/app-routing-react-router': '1.0.0' },
    })
    expect(await app.severity(rule, 'src/App.tsx')).toBe(2)
    expect(await (await project(reactApp)).severity(rule, 'src/App.tsx')).toBeUndefined()
  })

  it('reads the manifest next to the config URL, and a directory without one gets the defaults', async () => {
    const bare = await project(null)
    expect(await bare.severity('react-hooks/rules-of-hooks', 'src/a.ts')).toBe(0)
    expect(await bare.severity('molecule-local/no-class-code', 'src/a.ts')).toBe(2)
  })

  it('refuses a manifest it cannot parse instead of linting with the defaults', async () => {
    const root = await mkdtemp(join(tmpdir(), 'molecule-eslint-config-'))
    try {
      await writeFile(join(root, 'package.json'), '{ "dependencies": ')
      await expect(
        moleculeEslintConfig(pathToFileURL(join(root, 'eslint.config.js'))),
      ).rejects.toThrow(SyntaxError)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})

describe('generated resource clients', () => {
  const registration = { args: ['task'], clients: [{ path: './src/resources/task.ts' }] }

  it('names the mlcl command when a registered client file is missing', async () => {
    await expect(
      project(reactApp, {}, { generatedResourceClients: [registration] }),
    ).rejects.toThrow(
      'Generated resource client ./src/resources/task.ts is missing. Run mlcl resources task',
    )
  })

  it('installs the client rule once the client exists, excluding unit tests', async () => {
    const app = await project(
      reactApp,
      { 'src/resources/task.ts': 'export {}\n' },
      { generatedResourceClients: [registration] },
    )
    expect(await app.severity('molecule-resources/prefer-generated-client', 'src/App.tsx')).toBe(2)
    expect(
      await app.severity(
        'molecule-resources/prefer-generated-client',
        'src/__tests__/app.test.tsx',
      ),
    ).toBeUndefined()
    expect(
      await (
        await project(reactApp)
      ).severity('molecule-resources/prefer-generated-client', 'src/App.tsx'),
    ).toBeUndefined()
  })
})

describe('linting React components', () => {
  it('reports a hook called conditionally and an image without alt text', async () => {
    const app = await project(reactApp)
    const messages = await app.lint(
      `import { useState } from 'react'

export function Card({ open }: { open: boolean }) {
  if (open) useState(0)
  return <img src="/card.png" />
}
`,
      'src/Card.tsx',
    )
    expect(ruleIds(messages)).toEqual(
      expect.arrayContaining(['react-hooks/rules-of-hooks', 'jsx-a11y/alt-text']),
    )
    expect(messages.filter((message) => message.fatal)).toEqual([])
  })

  it('accepts a focusable separator with aria-valuenow, and judges one without it as before', async () => {
    const app = await project(reactApp)
    const splitter = (
      value: string,
    ): string => `export function Splitter({ onKeyDown }: { onKeyDown: () => void }) {
  return <div role="separator" ${value} tabIndex={0} onKeyDown={onKeyDown} />
}
`
    const a11y = (messages: { ruleId: string | null }[]): (string | null)[] =>
      ruleIds(messages).filter((id) => id?.startsWith('jsx-a11y/'))
    expect(a11y(await app.lint(splitter('aria-valuenow={50}'), 'src/Splitter.tsx'))).toEqual([])
    expect(a11y(await app.lint(splitter(''), 'src/Splitter.tsx'))).toEqual(
      expect.arrayContaining(['jsx-a11y/no-noninteractive-tabindex']),
    )
  })
})

describe('framework component files', () => {
  it('lints a Vue component, script included, with the separator correction', async () => {
    const app = await project({
      dependencies: { vue: '3.5.0' },
      devDependencies: {
        'eslint-plugin-vue': '10.12.0',
        'eslint-plugin-vuejs-accessibility': '2.6.3',
      },
    })
    const component = (attributes: string): string => `<script setup lang="ts">
const value: any = 1
const move = (): void => {}
</script>

<template>
  <div role="separator" ${attributes} @keydown="move" @click="move">{{ value }}</div>
</template>
`
    const accepted = await app.lint(
      component(':aria-valuenow="value" tabindex="0"'),
      'src/Pane.vue',
    )
    expect(messagesWithout(accepted, 'vuejs-accessibility/no-static-element-interactions')).toBe(
      true,
    )
    expect(ruleIds(accepted)).toContain('@typescript-eslint/no-explicit-any')
    expect(accepted.filter((message) => message.fatal)).toEqual([])
    const reported = await app.lint(component(''), 'src/Pane.vue')
    expect(ruleIds(reported)).toContain('vuejs-accessibility/no-static-element-interactions')
  })

  it('lints a Svelte component with its recommended rules and allows {@html}', async () => {
    const app = await project({
      dependencies: { svelte: '5.57.2' },
      devDependencies: { 'eslint-plugin-svelte': '3.23.1' },
    })
    const messages = await app.lint(
      `<script lang="ts">
  let { items, icon }: { items: string[]; icon: string } = $props()
</script>

{@html icon}
{#each items as item}
  <p>{item}</p>
{/each}
`,
      'src/List.svelte',
    )
    expect(messages.filter((message) => message.fatal)).toEqual([])
    expect(ruleIds(messages)).toContain('svelte/require-each-key')
    expect(ruleIds(messages)).not.toContain('svelte/no-at-html-tags')
  })

  it('leaves component files to no config where the workspace declares no framework plugin', async () => {
    const app = await project(reactApp)
    expect(app.config.some((block) => block.files?.flat().includes('**/*.vue'))).toBe(false)
    expect(app.config.some((block) => block.files?.flat().includes('**/*.svelte'))).toBe(false)
  })
})

describe('class names written as text (molecule-local/no-raw-class-names)', () => {
  const RULE = 'molecule-local/no-raw-class-names'
  const tailwindApp = { dependencies: { react: '19.2.0', tailwindcss: '4.3.3' } }
  const stylesheet = '@import "tailwindcss";\n@theme {\n  --color-brand: oklch(0.6 0.15 250);\n}\n'
  const rawClasses = (messages: { ruleId: string | null; message: string }[]): string[] =>
    messages.filter((message) => message.ruleId === RULE).map((message) => message.message)
  // A Tailwind bond that cannot say which call returns a class, as one older than that reading.
  const silentBond = 'export {}\n'

  it("reports the class names the workspace's Tailwind build turns into CSS, and names the line", async () => {
    const app = await project(tailwindApp, { 'src/index.css': stylesheet }, {}, silentBond)
    expect(await app.severity(RULE, 'src/Badge.tsx')).toBe(2)
    const messages = await app.lint(
      'export function Badge() {\n  return <div className="flex bg-brand chart-tooltip" />\n}\n',
      'src/Badge.tsx',
    )
    expect(rawClasses(messages)).toEqual([
      'Tailwind class "flex bg-brand" is written as text. Take it from getClassMap(): use the `cm.*` method that returns it, or add that method to UIClassMap in @molecule/app-ui and the ClassMap bonds. Class names belong only in the Tailwind bond packages (molecule AGENTS.md Rule 5).',
    ])
    expect(messages.find((message) => message.ruleId === RULE)).toMatchObject({
      line: 2,
      endLine: 2,
    })
    expect(messages.find((message) => message.ruleId === RULE)?.message).toContain(
      '"flex bg-brand"',
    )
  })

  it("leaves the app's own class names, a ClassMap call and a compared value alone", async () => {
    const app = await project(tailwindApp, { 'src/index.css': stylesheet }, {}, silentBond)
    const source = `const cm = getClassMap()
const chartTooltip = 'chart-tooltip'
if (layout === 'flex') {}
export const Badge = () => (
  <div className={cm.cn(cm.flex1, chartTooltip)} data-state="flex" />
)
`
    expect(rawClasses(await app.lint(source, 'src/Badge.tsx'))).toEqual([])
  })

  it('names the call that returns a class, from the class map the workspace installs, and writes it', async () => {
    // The stand-in shadows the repo's own bond, one level up: the workspace's is the one read.
    const bond =
      "export const classCallSource = (token) => (token === 'flex' ? \"cm.display('flex')\" : null)\n"
    const app = await project(tailwindApp, { 'src/index.css': stylesheet }, {}, bond)
    const lint = (source: string) => app.lint(source, 'src/Badge.tsx')
    const written = (source: string) =>
      new ESLint({ cwd: app.root, overrideConfigFile: true, overrideConfig: app.config, fix: true })
        .lintText(source, { filePath: join(app.root, 'src/Badge.tsx') })
        .then((results) => results[0]?.output)

    expect(rawClasses(await lint('export const Badge = () => <div className="flex" />\n'))).toEqual(
      [
        'Tailwind class "flex" is written as text. Write getClassMap().display(\'flex\') instead: calls on the class map (`const cm = getClassMap()`), which every styling bond answers. Class names belong only in the Tailwind bond packages (molecule AGENTS.md Rule 5).',
      ],
    )
    expect(await written('export const Badge = () => <div className="flex" />\n')).toBe(
      "import { getClassMap } from '@molecule/app-ui'\nexport const Badge = () => <div className={getClassMap().display('flex')} />\n",
    )
    // In a function the fix binds `cm` once at its top, as a component does.
    expect(
      rawClasses(await lint('export function Badge() {\n  return <div className="flex" />\n}\n')),
    ).toEqual([
      'Tailwind class "flex" is written as text. Write cm.display(\'flex\') instead: calls on the class map (`const cm = getClassMap()`), which every styling bond answers. Class names belong only in the Tailwind bond packages (molecule AGENTS.md Rule 5).',
    ])
    expect(await written('export function Badge() {\n  return <div className="flex" />\n}\n')).toBe(
      "import { getClassMap } from '@molecule/app-ui'\nexport function Badge() {\n  const cm = getClassMap()\n  return <div className={cm.display('flex')} />\n}\n",
    )
    expect(
      await written(
        'export function Badge() {\n  return (\n    <div className="flex">\n      <span className="flex" />\n    </div>\n  )\n}\n',
      ),
    ).toBe(
      "import { getClassMap } from '@molecule/app-ui'\nexport function Badge() {\n  const cm = getClassMap()\n  return (\n    <div className={cm.display('flex')}>\n      <span className={cm.display('flex')} />\n    </div>\n  )\n}\n",
    )
    // A value the module builds as it loads has no class map yet: it is never rewritten there.
    expect(
      rawClasses(
        await lint(
          "import { getClassMap } from '@molecule/app-ui'\nexport const KEY_BASE = cn('flex')\n",
        ),
      ),
    ).toEqual([
      'Tailwind class "flex" is written as text in a value the module builds as it loads, before the app has a class map, so no call can stand there. Write cm.display(\'flex\') instead, inside the function that uses the value. Class names belong only in the Tailwind bond packages (molecule AGENTS.md Rule 5).',
    ])
    expect(
      await written(
        "import { getClassMap } from '@molecule/app-ui'\nexport const KEY_BASE = cn('flex')\n",
      ),
    ).toBeUndefined()
    // A class the map has no call for is named on its own, and the calls beside it.
    expect(
      rawClasses(await lint('export const Badge = () => <div className="flex bg-brand" />\n')),
    ).toEqual([
      'Tailwind class "bg-brand" is written as text, and the class map has no call that returns it: add one to UIClassMap in @molecule/app-ui and the ClassMap bonds. The other classes of its string are getClassMap().display(\'flex\').',
    ])
  })

  it('turns the rule off where no Tailwind is installed, and leaves it reporting every class name on Tailwind 3', async () => {
    const root = await mkdtemp(join(tmpdir(), 'molecule-eslint-config-'))
    try {
      const configUrl = pathToFileURL(join(root, 'eslint.config.js'))
      await writeFile(
        join(root, 'package.json'),
        JSON.stringify({ dependencies: { express: '5.1.0' } }),
      )
      const plain = await moleculeEslintConfig(configUrl)
      expect(plain.find((block) => block.rules?.[RULE])?.rules?.[RULE]).toBe('off')

      await writeFile(
        join(root, 'package.json'),
        JSON.stringify({ devDependencies: { nativewind: '4.2.7' } }),
      )
      const nativeWind = await moleculeEslintConfig(configUrl)
      expect(nativeWind.find((block) => block.rules?.[RULE])?.rules?.[RULE]).toBe('error')
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('reads a stylesheet Tailwind cannot build as a failure of the config, never as a clean lint', async () => {
    const root = await mkdtemp(join(tmpdir(), 'molecule-eslint-config-'))
    try {
      await writeFile(
        join(root, 'package.json'),
        JSON.stringify({ dependencies: { tailwindcss: '4.3.3' } }),
      )
      await mkdir(join(root, 'src'))
      await writeFile(
        join(root, 'src/index.css'),
        '@import "tailwindcss";\n@import "./missing.css";\n',
      )
      // The stylesheet resolves `tailwindcss` where this package does.
      await symlink(
        dirname(dirname(require.resolve('eslint/package.json'))),
        join(root, 'node_modules'),
      )
      await expect(
        moleculeEslintConfig(pathToFileURL(join(root, 'eslint.config.js'))),
      ).rejects.toThrow(/could not be read from .*index\.css/)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})

describe('the class map a workspace installs (loadClassCallReader)', () => {
  /** Install a Tailwind bond's built entry under a directory. */
  const installBond = (under: string, source: string) => {
    const dist = join(under, 'node_modules', '@molecule', 'app-ui-tailwind', 'dist')
    return mkdir(dist, { recursive: true }).then(() => writeFile(join(dist, 'index.js'), source))
  }

  it('reads the bond the workspace installs, and else the one a monorepo hoists above it', async () => {
    const root = await mkdtemp(join(tmpdir(), 'molecule-eslint-config-'))
    const configUrl = pathToFileURL(join(root, 'packages', 'app', 'package.json'))
    try {
      await mkdir(join(root, 'packages', 'app'), { recursive: true })
      expect(await loadClassCallReader(configUrl)).toBeNull()
      await installBond(root, 'export const classCallSource = (token) => `hoisted ${token}`\n')
      expect((await loadClassCallReader(configUrl))?.classCallSource('flex')).toBe('hoisted flex')
      await installBond(
        join(root, 'packages', 'app'),
        "export const classCallSource = () => 'own'\n",
      )
      expect((await loadClassCallReader(configUrl))?.classCallSource('flex')).toBe('own')
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  /** A bond that reads a colour of the names it is given, and names the theme's `primary` alone. */
  const colourBond = `
export const COLOR_NAMES = ['primary']
export const classCallSource = (token, colours = []) => {
  const colour = /^(?:hover:)?bg-(.+)$/.exec(token)?.[1]
  if (!colour || !(COLOR_NAMES.includes(colour) || colours.has(colour))) return null
  return \`cm.bgColor('\${colour}')\`
}
`
  /** The Tailwind build of an app that adds `accent` to the theme's colours. */
  const accentBuild = { colourNames: () => new Set(['primary', 'accent', 'on-accent']) }
  /** The declaration file an app names its colours in. */
  const declare = (root: string, body: string, file = 'src/app-colors.d.ts') =>
    mkdir(dirname(join(root, file)), { recursive: true }).then(() =>
      writeFile(join(root, file), body),
    )

  it('reads a colour the app defines only once the app declares it for the type checker, and names it undeclared until then', async () => {
    const root = await mkdtemp(join(tmpdir(), 'molecule-eslint-config-'))
    const configUrl = pathToFileURL(join(root, 'package.json'))
    try {
      await installBond(root, colourBond)
      const before = await loadClassCallReader(configUrl, accentBuild)
      expect(before?.classCallSource('bg-primary')).toBe("cm.bgColor('primary')")
      expect(before?.classCallSource('bg-accent')).toBeNull()
      expect(before?.undeclaredColours?.(['bg-accent', 'hover:bg-on-accent'])).toEqual([
        'accent',
        'on-accent',
      ])
      // No colour of the app's is named among classes the build defines, or that the bond reads.
      expect(before?.undeclaredColours?.(['bg-primary', 'bg-nothing', 'p-4'])).toBeNull()

      await declare(
        root,
        "// interface AppColors { commented: true }\n/* 'not-real': true */\nexport {}\n\n/** The colours this app adds. 'glow': true */\ndeclare module '@molecule/app-ui' {\n  interface AppColors {\n    'tile-absent': true\n    accent: true // the brand's\n  }\n}\n",
      )
      const after = await loadClassCallReader(configUrl, accentBuild)
      expect(after?.classCallSource('bg-accent')).toBe("cm.bgColor('accent')")
      expect(after?.classCallSource('hover:bg-on-accent')).toBeNull()
      expect(after?.undeclaredColours?.(['bg-accent', 'hover:bg-on-accent'])).toEqual(['on-accent'])
      // A comment is no declaration, and a declared colour the build does not define is no colour.
      expect(after?.classCallSource('bg-commented')).toBeNull()
      expect(after?.classCallSource('bg-tile-absent')).toBeNull()

      // Elsewhere under `src` declares the same.
      await declare(
        root,
        "declare module '@molecule/app-ui' { interface AppColors { 'on-accent': true } }\n",
        'src/types/molecule.d.ts',
      )
      const everywhere = await loadClassCallReader(configUrl, accentBuild)
      expect(everywhere?.classCallSource('hover:bg-on-accent')).toBe("cm.bgColor('on-accent')")
      expect(everywhere?.undeclaredColours?.(['bg-accent', 'hover:bg-on-accent'])).toBeNull()
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('reads a workspace with no Tailwind build to read as having no colour of its own', async () => {
    const root = await mkdtemp(join(tmpdir(), 'molecule-eslint-config-'))
    const configUrl = pathToFileURL(join(root, 'package.json'))
    try {
      await installBond(root, colourBond)
      for (const build of [null, { strict: true }]) {
        const reading = await loadClassCallReader(configUrl, build)
        expect(reading?.classCallSource('bg-primary')).toBe("cm.bgColor('primary')")
        expect(reading?.classCallSource('bg-accent')).toBeNull()
        expect(reading?.undeclaredColours?.(['bg-accent'])).toBeNull()
      }
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it("hands the build's answer on two spellings of one rule to the bond, so a class under another spelling is read", async () => {
    const root = await mkdtemp(join(tmpdir(), 'molecule-eslint-config-'))
    const configUrl = pathToFileURL(join(root, 'package.json'))
    try {
      // A bond that names a call for `flex-grow` only when the build says it writes `grow` the same way.
      await installBond(
        root,
        `export const classCallSource = (token, colours, same) =>
  token === 'flex-grow' && same?.('flex-grow', 'grow') === true ? 'cm.flexGrow()' : null
`,
      )
      const oneRule = (written: string, emitted: string): boolean =>
        [written, emitted].join(' ') === 'flex-grow grow'
      // Without a build to ask, a class is read only as the very class its call emits.
      expect((await loadClassCallReader(configUrl))?.classCallSource('flex-grow')).toBeNull()
      expect(
        (await loadClassCallReader(configUrl, { sameRule: oneRule }))?.classCallSource('flex-grow'),
      ).toBe('cm.flexGrow()')
      expect(
        (await loadClassCallReader(configUrl, { sameRule: () => false }))?.classCallSource(
          'flex-grow',
        ),
      ).toBeNull()
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  /** A bond whose composer merges `pt-6` away before `p-4` once a merger is registered. */
  const mergingBond = `
export const classCallSource = () => null
export const classMap = { cn: (...tokens) => (globalThis.__merger && tokens.includes('p-4') ? tokens.filter((token) => token !== 'pt-6') : tokens).join(' ') }
`

  it('says whether the composer leaves a list as it stands, with the merger the styling bond registers', async () => {
    const root = await mkdtemp(join(tmpdir(), 'molecule-eslint-config-'))
    const configUrl = pathToFileURL(join(root, 'package.json'))
    try {
      await installBond(root, mergingBond)
      // With no styling bond beside the class map, nothing registers a merger.
      const plain = await loadClassCallReader(configUrl)
      expect(plain?.composerKeeps(['pt-6', 'p-4'])).toBe(true)

      const styling = join(root, 'node_modules', '@molecule', 'app-styling-tailwind', 'dist')
      await mkdir(styling, { recursive: true })
      await writeFile(
        join(styling, 'index.js'),
        'export const registerTailwindClassMerger = () => { globalThis.__merger = true }\n',
      )
      const merging = await loadClassCallReader(configUrl)
      expect(merging?.composerKeeps(['pt-6', 'p-4'])).toBe(false)
      expect(merging?.composerKeeps(['pt-6', 'text-sm'])).toBe(true)
    } finally {
      await rm(root, { recursive: true, force: true })
      delete globalThis.__merger
    }
  })

  it('says what the repository’s own class map and composer say', async () => {
    // The bonds this repository builds, as an app of this workspace installs them.
    const reading = await loadClassCallReader(new URL('../package.json', import.meta.url))
    expect(reading?.classCallSource('p-4')).toBe("cm.sp('p', 4)")
    expect(reading?.classCallSource('bg-emerald-500')).toBe("cm.bgColor('emerald-500')")
    expect(reading?.classCallSource('text-inherit')).toBe("cm.textColor('inherit')")
    // An app's colour is not the repository's to name: declared nowhere here.
    expect(reading?.classCallSource('bg-accent')).toBeNull()
    // The Tailwind styling bond registers the merger an app's startup does.
    expect(reading?.composerKeeps(['text-sm', 'text-primary'])).toBe(true)
    expect(reading?.composerKeeps(['pt-6', 'p-4'])).toBe(false)
    expect(reading?.composerKeeps(['text-secondary', 'text-glow-secondary'])).toBe(false)
  })

  it('names the font families the repository’s own class map reads only once declared, and no class it reads as it stands', async () => {
    const reading = await loadClassCallReader(new URL('../package.json', import.meta.url))
    expect(
      reading?.undeclaredFonts?.([
        'font-bold',
        'font-black',
        'font-sans',
        'font-handwriting',
        "font-['Inter']",
        "hover:font-['Noto_Sans_JP']",
        // A family the class reads from the theme's variable for it, as an app writes one of its own.
        '[font-family:var(--font-data)]',
        'md:[font-family:var(--font-data)]',
        'p-4',
      ]),
    ).toEqual(['handwriting', 'Inter', 'Noto Sans JP', 'data'])
    expect(reading?.undeclaredFonts?.(['font-bold', 'font-black', 'font-mono', 'p-4'])).toBeNull()
  })

  it('reads nothing from a bond that cannot say which call returns a class, or cannot be loaded', async () => {
    const root = await mkdtemp(join(tmpdir(), 'molecule-eslint-config-'))
    const configUrl = pathToFileURL(join(root, 'package.json'))
    try {
      await installBond(root, 'export {}\n')
      expect(await loadClassCallReader(configUrl)).toBeNull()
      await installBond(root, "export const classCallSource = 'not a function'\n")
      expect(await loadClassCallReader(configUrl)).toBeNull()
      await installBond(root, 'throw new Error("built against another install")\n')
      expect(await loadClassCallReader(configUrl)).toBeNull()
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('ignores generated test-results, playwright-report, coverage, .cache, and staging dirs while still linting src/', async () => {
    const root = await mkdtemp(join(tmpdir(), 'molecule-eslint-ignores-'))
    try {
      await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'tmp', type: 'module' }))
      for (const dir of [
        'test-results',
        'playwright-report',
        'coverage',
        '.cache',
        '.dist-staging-abc',
        'src',
      ]) {
        await mkdir(join(root, dir), { recursive: true })
      }
      // Deliberate lint violation placed in every ignored dir AND in src/ (negative control).
      const badCode = 'export function f() { try { return 1 } catch { return 2 } }\n'
      await writeFile(join(root, 'test-results', 'trace.js'), badCode)
      await writeFile(join(root, 'playwright-report', 'index.js'), badCode)
      await writeFile(join(root, 'coverage', 'lcov.js'), badCode)
      await writeFile(join(root, '.cache', 'cached.js'), badCode)
      await writeFile(join(root, '.dist-staging-abc', 'out.js'), badCode)
      await writeFile(join(root, 'src', 'bad.ts'), badCode)

      const overrideConfig = await moleculeEslintConfig(
        pathToFileURL(join(root, 'eslint.config.js')),
      )
      const eslint = new ESLint({ cwd: root, overrideConfigFile: true, overrideConfig })
      const results = await eslint.lintFiles(['.'])
      const files = results.map((r) => r.filePath)
      expect(files.some((f) => f.includes('test-results'))).toBe(false)
      expect(files.some((f) => f.includes('playwright-report'))).toBe(false)
      expect(files.some((f) => f.includes('coverage'))).toBe(false)
      expect(files.some((f) => f.includes('.cache'))).toBe(false)
      expect(files.some((f) => f.includes('.dist-staging-abc'))).toBe(false)
      // Negative control: real source violation is still reported.
      const srcResult = results.find((r) => r.filePath.endsWith('src/bad.ts'))
      expect(
        srcResult?.messages.some((m) => m.ruleId === 'molecule-local/require-catch-binding'),
      ).toBe(true)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})

/**
 * Whether no message has this rule id.
 *
 * @param messages - Lint messages.
 * @param rule - The rule id.
 * @returns True when the rule reported nothing.
 */
function messagesWithout(messages: { ruleId: string | null }[], rule: string): boolean {
  return !messages.some((message) => message.ruleId === rule)
}
