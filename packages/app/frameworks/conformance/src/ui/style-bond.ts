/**
 * Pluggable styling bond contract for UI conformance: pairs a {@link UIClassMap}
 * implementation with the stylesheet builder that compiles CSS for its emitted
 * class names, so the conformance kit can verify components and rendered pixels
 * against any web styling bond (Tailwind, plain CSS, CSS Modules, etc.).
 *
 * @module
 */

import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'

import { compile } from 'tailwindcss'

import type { UIClassMap } from '@molecule/app-ui'
import { classMap as tailwindClassMap } from '@molecule/app-ui-tailwind'

/**
 * A styling bond under test: the ClassMap implementation plus the stylesheet
 * generator that turns its emitted class names into CSS rules.
 */
export interface StyleBond {
  /** Short identifier for the bond (e.g. `'tailwind'`, `'plain-css'`). */
  readonly name: string
  /** The ClassMap implementation bonded via `setClassMap(...)`. */
  readonly classMap: UIClassMap
  /** Loads a builder that emits CSS for the given class names. */
  loadStylesheet(): Promise<(candidates: readonly string[]) => string>
}

const require = createRequire(import.meta.url)

let tailwindBuilder: Promise<(candidates: readonly string[]) => string> | undefined

const loadTailwindBuilder = async (): Promise<(candidates: readonly string[]) => string> => {
  const tailwindDir = dirname(require.resolve('tailwindcss/package.json'))
  const tailwindBondDir = dirname(require.resolve('@molecule/app-ui-tailwind/base.css'))
  const baseCss = readFileSync(join(tailwindBondDir, 'base.css'), 'utf8')
  const compiler = await compile(`@import 'tailwindcss';\n${baseCss}`, {
    base: tailwindBondDir,
    loadStylesheet: async (id: string, base: string) => {
      const path =
        id === 'tailwindcss'
          ? join(tailwindDir, 'index.css')
          : id.startsWith('./')
            ? join(base, id)
            : null
      if (!path) throw new Error(`framework-conformance: unexpected stylesheet import ${id}`)
      return { path, base: dirname(path), content: readFileSync(path, 'utf8') }
    },
  })
  return (candidates: readonly string[]) => compiler.build([...candidates])
}

/** The default Tailwind CSS styling bond. */
export const tailwindStyleBond: StyleBond = {
  name: 'tailwind',
  classMap: tailwindClassMap,
  loadStylesheet: () => {
    tailwindBuilder ??= loadTailwindBuilder()
    return tailwindBuilder
  },
}
