import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { afterAll, describe, expect, it } from 'vitest'

import { loadTailwindOracle, tailwindOracleForStylesheets } from '../tailwind.mjs'

/**
 * `loadTailwindOracle`: the Tailwind build of the workspace being linted, read once, answering which
 * class names that build turns into CSS. These run the real Tailwind 4 this repository installs.
 *
 * @module
 */

const require = createRequire(import.meta.url)
const roots: string[] = []
afterAll(() => Promise.all(roots.map((root) => rm(root, { recursive: true, force: true }))))
const workspace = async (
  manifest: Record<string, unknown> | null,
  files: Record<string, string>,
) => {
  const root = await mkdtemp(join(tmpdir(), 'molecule-tailwind-oracle-'))
  roots.push(root)
  // The workspace resolves packages (a stylesheet's npm import) where this package does.
  await symlink(
    dirname(dirname(require.resolve('eslint/package.json'))),
    join(root, 'node_modules'),
  )
  if (manifest) await writeFile(join(root, 'package.json'), JSON.stringify(manifest))
  for (const [file, text] of Object.entries(files)) {
    await mkdir(dirname(join(root, file)), { recursive: true })
    await writeFile(join(root, file), text)
  }
  return pathToFileURL(join(root, 'eslint.config.js'))
}
/** Tailwind resolves where this package does; a throwaway workspace has no install of its own. */
const RESOLVE_FROM = new URL('../package.json', import.meta.url)
/** A path no package resolves from, for a workspace without Tailwind 4. */
const NOWHERE = pathToFileURL(join(tmpdir(), 'molecule-nowhere', 'x.js'))
const webApp = { dependencies: { tailwindcss: '4.3.3' } }

describe('loadTailwindOracle', () => {
  it("reads the workspace's own stylesheet: stock classes, its theme's classes, and nothing else", async () => {
    const url = await workspace(webApp, {
      'src/index.css':
        '@import "tailwindcss";\n@theme {\n  --color-brand: oklch(0.6 0.15 250);\n}\n',
    })
    const oracle = await loadTailwindOracle(url, RESOLVE_FROM)
    expect(oracle && 'isClass' in oracle).toBe(true)
    if (!oracle || !('isClass' in oracle)) return
    expect(oracle.sources).toEqual([fileURLToPath(new URL('./src/index.css', url))])
    expect(oracle.isClass('flex')).toBe(true)
    expect(oracle.isClass('bg-brand')).toBe(true)
    expect(oracle.isClass('md:hover:bg-brand/50')).toBe(true)
    expect(oracle.isClass('chart-tooltip')).toBe(false)
    expect(oracle.isClass('btn-primary')).toBe(false)
    expect(oracle.isClass('')).toBe(false)
    expect(oracle.isUtilityPrefix('p-')).toBe(true)
    // `row-` starts `row-span-*`, so the interpolated value's name decides that one in the rule.
    expect(oracle.isUtilityPrefix('row-')).toBe(true)
    expect(oracle.isUtilityPrefix('min-w')).toBe(false)
    expect(oracle.isUtilityPrefix('hover:')).toBe(true)
    expect(oracle.isUtilityPrefix('invoice-')).toBe(false)
  })

  it("tells two spellings of one rule from two rules by the build's own CSS, the class's name aside", async () => {
    const oracle = await loadTailwindOracle(await workspace(webApp, {}), RESOLVE_FROM)
    expect(oracle && 'sameRule' in oracle).toBe(true)
    if (!oracle || !('sameRule' in oracle)) return
    expect(oracle.sameRule('flex-shrink-0', 'shrink-0')).toBe(true)
    expect(oracle.sameRule('z-[60]', 'z-60')).toBe(true)
    expect(oracle.sameRule('hover:bg-white/[0.05]', 'hover:bg-white/5')).toBe(true)
    // A rule of its own, whichever way it is spelled.
    expect(oracle.sameRule('p-4', 'p-5')).toBe(false)
    expect(oracle.sameRule('p-4', 'px-4')).toBe(false)
    expect(oracle.sameRule('p-4', 'p-4')).toBe(true)
    // A share as a fraction is the same share as a percent, and a negated value is the same negated.
    expect(oracle.sameRule('opacity-[0.07]', 'opacity-7')).toBe(true)
    expect(oracle.sameRule('opacity-[0.07]', 'opacity-8')).toBe(false)
    expect(oracle.sameRule('rotate-[-6deg]', '-rotate-6')).toBe(true)
    expect(oracle.sameRule('outline-offset-[-1px]', '-outline-offset-1')).toBe(true)
    // A length in pixels is not the step of a scale that is in rems.
    expect(oracle.sameRule('ml-[240px]', 'ml-60')).toBe(false)
    // A name the build gives no CSS spells nothing.
    expect(oracle.sameRule('p-4', 'chart-tooltip')).toBe(false)
    expect(oracle.sameRule('chart-tooltip', 'p-4')).toBe(false)
    // A class whose own value says its name, as a font family named after its class.
    expect(oracle.sameRule('[font-family:var(--font-sans)]', 'font-sans')).toBe(true)
    expect(oracle.sameRule('[font-family:var(--font-sans)]', 'font-serif')).toBe(false)
    // A length of zero is the same with its unit and without it.
    expect(
      oracle.sameRule('shadow-[0px_12px_rgba(0,0,0,0.1)]', 'shadow-[0_12px_rgba(0,0,0,0.1)]'),
    ).toBe(true)
    expect(
      oracle.sameRule('shadow-[0px_12px_rgba(0,0,0,0.1)]', 'shadow-[0_14px_rgba(0,0,0,0.1)]'),
    ).toBe(false)
    // A colour mixed towards transparent is that colour at that share, whatever the space.
    expect(
      oracle.sameRule(
        'bg-[color-mix(in_srgb,var(--color-red-500)_10%,transparent)]',
        'bg-red-500/10',
      ),
    ).toBe(true)
    expect(
      oracle.sameRule(
        'bg-[color-mix(in_srgb,var(--color-red-500)_10%,transparent)]',
        'bg-red-500/20',
      ),
    ).toBe(false)
    // Towards another colour, the space is part of the colour.
    expect(
      oracle.sameRule(
        'bg-[color-mix(in_srgb,white_10%,black)]',
        'bg-[color-mix(in_oklab,white_10%,black)]',
      ),
    ).toBe(false)
    // A quoted text is not a value: `0px` as content is the text it says.
    expect(oracle.sameRule("content-['0px']", "content-['0']")).toBe(false)
    // The same text is one rule in either kind of quotes, and a zero after the point is no value.
    expect(oracle.sameRule('after:content-[""]', "after:content-['']")).toBe(true)
    expect(oracle.sameRule('content-["a b"]', "content-['a b']")).toBe(true)
    expect(oracle.sameRule('content-["a"]', "content-['b']")).toBe(false)
    expect(oracle.sameRule('leading-[1.0]', 'leading-[1]')).toBe(true)
    expect(oracle.sameRule('leading-[1.5]', 'leading-[1]')).toBe(false)
    // A filter's share as a number is the same share as a percent, and `rgb()` is `rgba()`. Each
    // pair was asked of Chromium 156 (2026-12-08): the same computed style and the same pixels.
    expect(oracle.sameRule('grayscale-[0.3]', 'grayscale-30')).toBe(true)
    expect(oracle.sameRule('grayscale-[0.3]', 'grayscale-31')).toBe(false)
    expect(
      oracle.sameRule(
        'shadow-[0_8px_30px_rgb(0,0,0,0.04)]',
        'shadow-[0_8px_30px_rgba(0,0,0,0.04)]',
      ),
    ).toBe(true)
    expect(
      oracle.sameRule(
        'shadow-[0_8px_30px_rgb(0,0,0,0.04)]',
        'shadow-[0_8px_30px_rgba(0,0,0,0.05)]',
      ),
    ).toBe(false)
    // The whitespace after a comma separates values and is nothing of its own.
    expect(oracle.sameRule('auto-rows-fr', 'auto-rows-[minmax(0,1fr)]')).toBe(true)
    expect(oracle.sameRule('auto-rows-fr', 'auto-rows-[1fr]')).toBe(false)
    // A class written to win by a `!` after it, as Tailwind 4 writes it, is the one Tailwind 3
    // wrote with it in front; and neither is the class without it.
    expect(oracle.sameRule('!text-sm', 'text-sm!')).toBe(true)
    expect(oracle.sameRule('text-sm', 'text-sm!')).toBe(false)
    // A text in quotes is not touched by either: a comma and an `rgb(` inside it are its own.
    expect(oracle.sameRule("content-['a, b']", "content-['a,b']")).toBe(false)
    expect(oracle.sameRule("content-['rgb(1)']", "content-['rgba(1)']")).toBe(false)
    // The CSS of one class is the build's answer itself.
    expect(oracle.ruleOf('shrink-0')).toBe('.shrink-0 {\n  flex-shrink: 0;\n}\n')
    expect(oracle.ruleOf('chart-tooltip')).toBeNull()
  })

  it('falls back to stock Tailwind where no stylesheet starts a build', async () => {
    const oracle = await loadTailwindOracle(await workspace(webApp, {}), RESOLVE_FROM)
    expect(oracle && 'isClass' in oracle && oracle.isClass('flex')).toBe(true)
    expect(oracle && 'sources' in oracle && oracle.sources[0]).toContain(
      'no stylesheet imports Tailwind',
    )
  })

  it('gives a workspace without Tailwind no oracle, and one on Tailwind 3 a strict answer', async () => {
    const none = await workspace({ dependencies: { react: '19.2.0' } }, {})
    await expect(loadTailwindOracle(none, NOWHERE)).resolves.toBeNull()
    // Even when a sibling workspace in the same monorepo hoisted @tailwindcss/node, a workspace
    // that neither declares Tailwind nor imports it in a stylesheet (such as a backend api/
    // workspace or a non-Tailwind web app) must still get no oracle.
    const apiInMonorepo = await workspace({ dependencies: { '@molecule/api-bond': '1.0.5' } }, {})
    await expect(loadTailwindOracle(apiInMonorepo, RESOLVE_FROM)).resolves.toBeNull()
    const nativeWind = await workspace(
      { devDependencies: { nativewind: '4.2.7', tailwindcss: '3.4.19' } },
      {},
    )
    await expect(loadTailwindOracle(nativeWind, NOWHERE)).resolves.toEqual({ strict: true })
  })

  it('names the stylesheet Tailwind could not read, instead of answering nothing', async () => {
    const url = await workspace(webApp, {
      'src/index.css': '@import "tailwindcss";\n@import "./missing.css";\n',
    })
    await expect(loadTailwindOracle(url, RESOLVE_FROM)).rejects.toThrow(
      /could not be read from .*index\.css/,
    )
  })

  it('reads a stylesheet built outside a workspace, such as the Tailwind bond of the molecule repo', async () => {
    const molecule = fileURLToPath(new URL('../../../../', import.meta.url))
    const oracle = await tailwindOracleForStylesheets(
      [
        {
          css: '@import "tailwindcss";\n@import "@molecule/app-ui-tailwind/base.css";\n',
          base: molecule,
          source: join(molecule, 'packages/app/bonds/ui/tailwind/base.css'),
        },
      ],
      RESOLVE_FROM,
    )
    expect(oracle.isClass('flex')).toBe(true)
    expect(oracle.isClass('bg-surface-secondary')).toBe(true)
    expect(oracle.isClass('text-on-surface-variant')).toBe(true)
    expect(oracle.isClass('chart-tooltip')).toBe(false)
  })
})
