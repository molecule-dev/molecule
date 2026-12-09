/**
 * Tests for the shipped stylesheets of `@molecule/app-ui-tailwind`: `theme.css`, which every
 * build loads, and `base.css`, which adds the list of every value a primitive can return for a
 * build that cannot read the app's calls.
 *
 * `base.css` is the base ClassMap stylesheet every molecule app loads, so
 * shared CSS assets that feature packages reference by name must live here.
 *
 * @module
 */

import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import { compile } from 'tailwindcss'
import { describe, expect, it } from 'vitest'

const dir = fileURLToPath(new URL('../../', import.meta.url))
const baseCss = readFileSync(`${dir}base.css`, 'utf8')
const themeCss = readFileSync(`${dir}theme.css`, 'utf8')

/**
 * Compiles `base.css` (plus any app CSS loaded after it) the way an app's
 * Tailwind build does, and returns the CSS generated for one `dark:` utility.
 *
 * @param appCss - CSS an app loads after `base.css`.
 * @returns The generated rule for `dark:underline`.
 */
const darkRule = async (appCss = ''): Promise<string> => {
  const compiler = await compile(`${baseCss}\n${appCss}\n@tailwind utilities;`, {
    loadStylesheet: async (id: string) => {
      if (id !== './theme.css')
        throw new Error(`base.css must import only its theme (asked for ${id})`)
      return { path: `${dir}theme.css`, base: dir, content: themeCss }
    },
  })
  const out = compiler.build(['dark:underline'])
  return out.slice(out.indexOf('.dark\\:underline'))
}

describe('the two stylesheets', () => {
  it('base.css imports the theme, and adds only the list of what a primitive can return', () => {
    // Every rule lives in the theme, so the two files cannot drift apart.
    expect(baseCss.match(/^@import .*;$/gm)).toEqual(["@import './theme.css';"])
    const own = baseCss
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line && !line.startsWith('@import '))
    expect(own.length).toBeGreaterThan(10)
    expect(
      own.filter((line) => !line.startsWith('@source inline("') || !line.endsWith('");')),
    ).toEqual([])
  })

  it('the theme carries every list line a component helper needs, which no call reading gives', () => {
    // A helper composes its classes while the app runs, so a build that reads the calls still
    // needs these: the theme is what such a build loads.
    for (const line of [
      'grid-cols-{1,2,3,4,5,6,12}',
      'sm:grid-cols-2 lg:grid-cols-{3,4,6} xl:grid-cols-{5,6,12}',
    ]) {
      expect(themeCss).toContain(`@source inline("${line}");`)
    }
    expect(themeCss).toContain('@source inline("flex flex-row flex-col')
    expect(themeCss).toContain('@theme {')
    expect(baseCss).not.toContain('@theme {')
  })
})

describe('base.css dark variant', () => {
  it('ties `dark:` utilities to the theme bond mode, not the browser preference', async () => {
    const rule = await darkRule()
    expect(rule).toContain(`[data-mol-mode='dark']`)
    expect(rule).not.toContain('prefers-color-scheme')
  })

  it('lets an app that still defines its own `dark` variant keep it', async () => {
    const rule = await darkRule('@custom-variant dark (&:where(.dark, .dark *));')
    expect(rule).toContain('.dark *')
    expect(rule).not.toContain('data-mol-mode')
  })
})

describe('theme.css shared animations', () => {
  it('defines the `mol-pulse` keyframes referenced by live/recording status dots', () => {
    // Feature packages (e.g. @molecule/app-audio-recorder-react) reference
    // `animation: mol-pulse ...` by name and never redefine the keyframes, so
    // the definition must ship here or the dot renders static.
    expect(themeCss).toContain('@keyframes mol-pulse')
  })

  it('gives `mol-pulse` a real opacity + scale pulse (not an empty stub)', () => {
    const block = themeCss.slice(themeCss.indexOf('@keyframes mol-pulse'))
    expect(block).toMatch(/opacity:\s*0?\.\d+/)
    expect(block).toMatch(/transform:\s*scale\(/)
  })
})
