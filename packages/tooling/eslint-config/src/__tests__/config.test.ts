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

  it('installs the client rule once the client exists', async () => {
    const app = await project(
      reactApp,
      { 'src/resources/task.ts': 'export {}\n' },
      { generatedResourceClients: [registration] },
    )
    expect(await app.severity('molecule-resources/prefer-generated-client', 'src/App.tsx')).toBe(2)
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
      expect((await loadClassCallReader(configUrl))?.('flex')).toBe('hoisted flex')
      await installBond(
        join(root, 'packages', 'app'),
        "export const classCallSource = () => 'own'\n",
      )
      expect((await loadClassCallReader(configUrl))?.('flex')).toBe('own')
    } finally {
      await rm(root, { recursive: true, force: true })
    }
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
