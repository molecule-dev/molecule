/**
 * Tests that every call the reader writes is a call the interface takes.
 *
 * @remarks
 * The reader makes each call on the real class map and checks that it returns its class, which
 * says nothing about the types: a string property written as a call, an argument left out that
 * the interface requires, or a value the table accepts and the interface does not would all run,
 * and none would compile. So the calls for every class the table enumerates are compiled here
 * against `UIClassMap`, the type a component's `cm` has.
 *
 * @module
 */

import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import ts from 'typescript'
import { describe, expect, it } from 'vitest'

import { emitPrimitive, sampleCalls } from '../primitives.js'
import { PRIMITIVE_SPECS } from '../primitiveSpecs.js'
import { classCallSource } from '../rewrite.js'

/** A path inside this package that no file has: its module is served from memory. */
const VIRTUAL = resolve(dirname(fileURLToPath(import.meta.url)), 'calls-the-reader-writes.ts')

/** The lines before the first call in the module the calls are compiled in. */
const HEADER = [
  "import type { UIClassMap } from '@molecule/app-ui'",
  '',
  'declare const cm: UIClassMap',
  '',
  'export const calls = [',
]

/**
 * Compile calls, one to a line, as a component would write them on a class map.
 *
 * @param calls - The calls, each `cm.…` or `cm.when(…).…`.
 * @param beside - Other files of the module's directory, by name: an app's declarations.
 * @returns For each call the compiler refuses, by its index, the compiler's messages.
 */
function refused(
  calls: readonly string[],
  beside: Record<string, string> = {},
): Map<number, string> {
  const text = [...HEADER, ...calls.map((call) => `${call},`), ']', ''].join('\n')
  const options: ts.CompilerOptions = {
    strict: true,
    noEmit: true,
    target: ts.ScriptTarget.ESNext,
    module: ts.ModuleResolutionKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    skipLibCheck: true,
    types: [],
  }
  const host = ts.createCompilerHost(options)
  const files = new Map<string, string>([
    [VIRTUAL, text],
    ...Object.entries(beside).map(([name, content]) => [resolve(dirname(VIRTUAL), name), content]),
  ])
  const isVirtual = (fileName: string): boolean => files.has(resolve(fileName))
  const getSourceFile = host.getSourceFile.bind(host)
  host.getSourceFile = (fileName, languageVersion, onError, shouldCreate) =>
    isVirtual(fileName)
      ? ts.createSourceFile(
          resolve(fileName),
          files.get(resolve(fileName)) ?? '',
          languageVersion,
          true,
        )
      : getSourceFile(fileName, languageVersion, onError, shouldCreate)
  host.fileExists = (fileName) => isVirtual(fileName) || ts.sys.fileExists(fileName)
  host.readFile = (fileName) =>
    isVirtual(fileName) ? files.get(resolve(fileName)) : ts.sys.readFile(fileName)
  host.writeFile = () => undefined
  const program = ts.createProgram([...files.keys()], options, host)
  const refusals = new Map<number, string>()
  for (const diagnostic of ts.getPreEmitDiagnostics(program)) {
    if (!diagnostic.file || diagnostic.start === undefined) continue
    const { line } = diagnostic.file.getLineAndCharacterOfPosition(diagnostic.start)
    if (line < HEADER.length || line >= HEADER.length + calls.length) continue
    const message = ts.flattenDiagnosticMessageText(diagnostic.messageText, ' ')
    refusals.set(line - HEADER.length, `${refusals.get(line - HEADER.length) ?? ''}${message}; `)
  }
  return refusals
}

describe('the calls the reader writes', () => {
  it(
    'are calls the interface takes, for every class the table enumerates',
    { timeout: 120_000 },
    () => {
      const tokens = new Set<string>()
      for (const spec of Object.values(PRIMITIVE_SPECS))
        for (const args of sampleCalls(spec)) {
          const token = emitPrimitive(spec, args)
          if (token) tokens.add(token)
        }
      // A value a class leaves out, a member that is a class of its own, and a condition.
      for (const token of [
        'rounded',
        'rounded-t',
        'resize',
        'shadow',
        'border-b',
        'border-error/50',
        'tabular-nums',
        'truncate',
        'sr-only',
        'dark:antialiased',
        'dark:text-primary',
        'focus-within:ring-error/50',
      ])
        tokens.add(token)
      const written: [string, string][] = []
      for (const token of tokens) {
        const call = classCallSource(token)
        if (call) written.push([token, call])
      }
      expect(written.length).toBeGreaterThan(1000)
      const refusals = refused(written.map(([, call]) => call))
      expect(
        Object.fromEntries([...refusals].map(([at, message]) => [written[at]?.[0], message])),
      ).toEqual({})
    },
  )

  it('are refused when a component could not write them: the check above can fail', () => {
    // A string property called, and a required argument left out.
    expect([...refused(['cm.tabularNumbers()', 'cm.cornerRadius()']).keys()]).toEqual([0, 1])
    expect(refused(['cm.tabularNumbers', "cm.cornerRadius('default')"]).size).toBe(0)
  })

  it(
    'take a colour an app declares in src/app-colors.d.ts, exactly as the interface documents, and refuse it until the app declares it',
    { timeout: 120_000 },
    () => {
      const calls = [
        "cm.bgColor('tile-absent')",
        "cm.textColor('tile-absent', 50)",
        "cm.bgColor('emerald-500')",
      ]
      // The palette the bond names is the interface's own; a colour of the app's is not, until declared.
      expect([...refused(calls).keys()]).toEqual([0, 1])
      // Declared as the documentation shows, it is; and a colour the declaration leaves out still is not.
      const declared = { 'app-colors.d.ts': documentedDeclaration() }
      expect(refused(calls, declared).size).toBe(0)
      expect([...refused(["cm.bgColor('tile-present')"], declared).keys()]).toEqual([0])
    },
  )

  it(
    'take the conditions, the widths, the ranges and the fallbacks the flagship apps needed, and refuse what is no value of them',
    { timeout: 120_000 },
    () => {
      const taken = [
        "cm.when({ group: 'hover', name: 'reaction' }).textColor('primary')",
        "cm.when({ descendants: 'button' }).minH({ px: 44 })",
        "cm.when({ children: 'button' }).flexShrink(0)",
        'cm.when({ children: true }).flexShrink(0)',
        "cm.when({ from: { px: 480 } }).textSize('6xl')",
        "cm.when({ below: { px: 420 } }).display('block')",
        "cm.when({ on: 'hover', important: true }).bgColor('surface-secondary')",
        'cm.gridTemplate([{ min: 0, max: { fr: 1 } }, { px: 320 }])',
        "cm.gridTemplate(['max-content', 'min-content', { min: 'auto', max: 'max-content' }])",
        "cm.gridAutoTracks({ min: 0, max: { fr: 1 } }, 'y')",
        "cm.bgGradient({ to: 'bottom-right', stops: [{ color: 'primary' }] })",
        "cm.bgGradient({ angle: 160, stops: [{ color: 'primary', alpha: 8, at: 100 }, { color: 'transparent' }] })",
        "cm.bgGradient({ angle: 45, stops: [{ color: { var: '--glow', fallback: 'white' } }] })",
        "cm.bgImage('https://example.com/a.png')",
        "cm.textColor({ var: '--color-on-warning', fallback: '#2a1c00' })",
        "cm.sp('pb', { safeArea: 'bottom' })",
        'cm.hideScrollbar',
        classCallSource('[scrollbar-width:none] [&::-webkit-scrollbar]:hidden')!,
        'cm.enter()',
        'cm.enter({ opacity: 0, scale: 95, side: "bottom" })',
        'cm.exit({ side: "right" })',
        classCallSource('animate-in fade-in-0')!,
        "cm.outlineStyle('dashed')",
        'cm.grayscale()',
        'cm.grayscale(30)',
        'cm.borderWidth({ px: 1.5 })',
        'cm.verticalAlign({ px: -3 })',
      ]
      expect(
        Object.fromEntries([...refused(taken)].map(([at, message]) => [taken[at], message])),
      ).toEqual({})
      // A gradient runs by its angle or by its side, never both and never neither. A least of a
      // track is nothing, its content or a length: not a number. A fallback is a colour the theme
      // holds in every build: not one of the palette, and not a variable. The outline removed is
      // the member that gives its width.
      const notTaken = [
        'cm.bgGradient({ stops: [{ color: "primary" }] })',
        'cm.bgGradient({ angle: 135, to: "top", stops: [{ color: "primary" }] })',
        'cm.gridTemplate([{ min: 1, max: { fr: 1 } }])',
        'cm.textColor({ var: "--x", fallback: "emerald-500" })',
        'cm.textColor({ var: "--x", fallback: { var: "--y" } })',
        'cm.outlineStyle("none")',
        'cm.when({ from: { px: "480" } })',
        'cm.when({ descendants: true })',
        // An edge takes one of its sides, and no other key.
        'cm.enter({ side: "up" })',
        'cm.enter({ colour: "primary" })',
        'cm.enter("fade")',
      ]
      expect([...refused(notTaken).keys()]).toEqual(notTaken.map((_, at) => at))
    },
  )
})

/** The interface's source, where its documentation shows the declaration an app writes. */
const CORE = fileURLToPath(new URL('../../../../../core/ui/src/primitives.ts', import.meta.url))

/**
 * The declaration the interface's documentation shows, read from its source so that what is
 * documented and what is tested cannot drift.
 */
function documentedDeclaration(): string {
  const source = readFileSync(CORE, 'utf8')
  const doc = /\/\*\*((?:(?!\*\/)[\s\S])*?)\*\/\n(?:\/\/[^\n]*\n)*export interface AppColors/.exec(
    source,
  )?.[1]
  const block = /```ts\n([\s\S]*?)```/.exec(doc ?? '')?.[1]
  if (!block) throw new Error('AppColors no longer documents the declaration an app writes')
  return block.replace(/^ *\* ?/gm, '')
}
