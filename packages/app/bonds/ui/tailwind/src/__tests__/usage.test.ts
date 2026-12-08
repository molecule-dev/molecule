/**
 * Tests for reading the classes of a file's class-map calls out of its source: what is read in
 * each framework's file and in a compiled package, what a value the file does not write out
 * stands for, what is reported, and that every class read is one the Tailwind build knows.
 *
 * @module
 */

import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { compile } from 'tailwindcss'
import * as ts from 'typescript'
import { describe, expect, it } from 'vitest'

import { appNamesIn } from '../appNames.js'
import { classMap } from '../classMap.js'
import type { AppNames } from '../primitives.js'
import { COLOR_NAMES, SPACING_STEP_NAMES } from '../primitiveSpecs.js'
import type { UsedClasses } from '../usage.js'
import { classesUsedIn } from '../usage.js'

/** Every class every read gave, for the last test: the Tailwind build knows each of them. */
const all = new Set<string>()

/** Reads a file as the build does, and keeps its classes. */
const read = (file: string, text: string, declarations?: string): UsedClasses => {
  const used = classesUsedIn(file, text, { typescript: ts, classMap, declarations })
  for (const className of used.classes) all.add(className)
  return used
}

/** The same classes, whatever order they came in. */
const same = (found: readonly string[], expected: readonly string[]): void => {
  expect([...found].sort()).toEqual([...expected].sort())
}

/** The classes a file's calls give, sorted, and nothing else reported. */
const classes = (file: string, text: string, declarations?: string): string[] => {
  const used = read(file, text, declarations)
  expect(used.unseen).toEqual([])
  return [...used.classes].sort()
}

const SETUP = "import { getClassMap } from '@molecule/app-ui'\nconst cm = getClassMap()\n"

describe('the class-map calls of a file', () => {
  it('gives the classes of each call written out, and where each call is', () => {
    const used = read(
      'Card.tsx',
      `${SETUP}export const card = () => (
  <aside className={cm.cn(cm.surface, cm.sp('p', 4), cm.cornerRadius('lg'), cm.flex)}>
    <a className={cm.when({ on: 'hover' }).textColor('primary')}>x</a>
    <a className={cm.sp('mt', -2)}>y</a>
  </aside>
)
`,
    )
    expect(used.classes.sort()).toEqual([
      '-mt-2',
      'bg-surface',
      'flex',
      'flex-nowrap',
      'flex-row',
      'hover:text-primary',
      'items-stretch',
      'justify-start',
      'p-4',
      'rounded-lg',
    ])
    expect(used.calls).toEqual([
      { line: 4, column: 27, member: 'surface', written: 'cm.surface' },
      { line: 4, column: 39, member: 'sp', written: "cm.sp('p', 4)" },
      { line: 4, column: 54, member: 'cornerRadius', written: "cm.cornerRadius('lg')" },
      { line: 4, column: 77, member: 'flex', written: 'cm.flex' },
      {
        line: 5,
        column: 19,
        member: 'textColor',
        written: "cm.when({ on: 'hover' }).textColor('primary')",
      },
      { line: 6, column: 19, member: 'sp', written: "cm.sp('mt', -2)" },
    ])
    expect(used.unseen).toEqual([])
  })

  it('reads an argument written `undefined` as an optional argument left out', () => {
    // A typed call skips an optional argument by writing `undefined` where it stands.
    expect(
      classes(
        'Card.tsx',
        `${SETUP}export const card = cm.cn(cm.borderWidth(undefined, 'bottom'), cm.borderColor('primary', undefined, 20), cm.shadow(undefined))\n`,
      ),
    ).toEqual(['border-b', 'border-primary/20', 'shadow'])
  })

  it("gives the classes of the room kept clear at an edge, of a hidden scrollbar, of a width of the app's own, of children of one kind, and of the class written as the one that wins", () => {
    const used = read(
      'Nav.tsx',
      `${SETUP}export const nav = cm.cn(
  cm.sp('pb', { safeArea: 'bottom' }),
  cm.hideScrollbar,
  cm.when({ from: { px: 480 } }).textSize('6xl'),
  cm.when({ below: { px: 420 } }).displayBlock,
  cm.when({ descendants: 'button' }).minH({ px: 44 }),
  cm.when({ children: 'button' }).shrink0,
  cm.when({ group: 'hover', name: 'reaction' }).textColor('primary'),
  cm.when({ important: true }).textSize('5xl'),
  cm.bgGradient({ to: 'bottom-right', stops: [{ color: 'primary' }] }),
  cm.bgImage('https://example.com/a.png'),
  cm.textColor({ var: '--color-on-warning', fallback: '#2a1c00' }),
)
`,
    )
    // A width of the app's own is that width, never a step of the theme's scale.
    expect(used.classes).not.toContain('sm:text-6xl')
    same(used.classes, [
      'pb-[env(safe-area-inset-bottom)]',
      '[scrollbar-width:none]',
      '[&::-webkit-scrollbar]:hidden',
      'min-[480px]:text-6xl',
      'max-[420px]:block',
      '[&_button]:min-h-[44px]',
      '[&>button]:shrink-0',
      'group-hover/reaction:text-primary',
      'text-5xl!',
      'bg-[linear-gradient(to_bottom_right,var(--color-primary))]',
      "bg-[url('https://example.com/a.png')]",
      'text-[var(--color-on-warning,#2a1c00)]',
    ])
    expect(used.unseen).toEqual([])
  })

  it('follows the map under another name, through a getter, a namespace import and a member taken out', () => {
    expect(
      classes(
        'a.ts',
        `import * as ui from '@molecule/app-ui'
import { classMap as map, getClassMap } from '@molecule/app-ui'
const first = map
const second = first
const { srOnly, card: panel } = getClassMap()
const solid = (cm: UIClassMap) => cm.flex
const page = () => ui.getClassMap().srOnly
export const a = () => [second.displayBlock, page(), panel(), srOnly, solid(map)]
`,
      ),
    ).toEqual([
      'bg-surface',
      'block',
      'border',
      'border-border',
      'flex',
      'flex-nowrap',
      'flex-row',
      'items-stretch',
      'justify-start',
      'rounded-lg',
      'shadow-sm',
      'sr-only',
      'text-foreground',
    ])
  })

  it('reads what a constant, an enum member and a written object give it', () => {
    expect(
      classes(
        'a.ts',
        `${SETUP}const SIZE = 'lg'
enum Weight {
  Strong = 'semibold',
}
const SIZES = { small: 'sm', large: 'lg' } as const
const STEPS = [1, 2]
export const a = () => [
  cm.textSize(SIZE),
  cm.fontWeight(Weight.Strong),
  cm.textSize(SIZES.large),
  cm.sp('p', STEPS[1]),
  cm.textSize('md' as const),
]
`,
      ),
    ).toEqual(['font-semibold', 'p-2', 'text-lg'])
  })

  it('takes both sides of a choice written in the call', () => {
    expect(
      classes('a.ts', `${SETUP}cm.textSize(dense ? 'sm' : 'lg')\ncm.sp('p', tight ? 1 : 2)\n`),
    ).toEqual(['p-1', 'p-2', 'text-lg', 'text-sm'])
    // A side that is not written out stands for every value, and the written side is among them.
    expect(classes('a.ts', `${SETUP}cm.gap(gap ?? 2)\n`)).toHaveLength(SPACING_STEP_NAMES.length)
  })

  it('reads a compiled package through the declarations beside it', () => {
    const padding = classes(
      'dist/row.js',
      `import * as app_ui from "@molecule/app-ui";
function useRow(cm, level) {
  return app_ui.getClassMap().cn(cm.flex, cm.sp('p', level), cm.textSize('sm'));
}
`,
      `import { UIClassMap } from "@molecule/app-ui";
export declare function useRow(cm: UIClassMap, level: number): string;
`,
    )
    // `level` is not written out: the padding takes every step, and never a negative one.
    expect(padding.filter((name) => name.startsWith('p-'))).toHaveLength(SPACING_STEP_NAMES.length)
    expect(padding).toContain('p-0.5')
    expect(padding.filter((name) => !name.startsWith('p-'))).toEqual([
      'flex',
      'flex-nowrap',
      'flex-row',
      'items-stretch',
      'justify-start',
      'text-sm',
    ])
    expect(
      classes(
        'dist/row.js',
        `import * as app_ui from "@molecule/app-ui";\nconst cm = app_ui.getClassMap();\nexport const row = () => cm.when({ from: 'md' }).gridColumns(2);\n`,
      ),
    ).toEqual(['md:grid-cols-2'])
  })
})

describe('a Svelte, Vue or Angular file', () => {
  it('reads a Svelte 5 component: its runes and the expressions of its template', () => {
    expect(
      classes(
        'Row.svelte',
        `<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'
  const cm = $derived(getClassMap())
</script>

<div class={cm.cn(cm.surface, cm.sp('p', 4))}>
  <span class={cm.formError}>{cm.textSize('sm')}</span>
  {@const inner = cm.cn(cm.flex, cm.gap(1))}
</div>
`,
      ),
    ).toEqual([
      'bg-surface',
      'flex',
      'flex-nowrap',
      'flex-row',
      'gap-1',
      'items-stretch',
      'justify-start',
      'mt-1',
      'p-4',
      'text-error',
      'text-sm',
    ])
  })

  it('reads a Vue component: its script and its class bindings', () => {
    expect(
      classes(
        'Row.vue',
        `<script setup lang="ts">
import { getClassMap } from '@molecule/app-ui'
const cm = getClassMap()
</script>

<template>
  <div :class="cm.cn(cm.page, cm.flex({ direction: 'col' }))">
    <h1 :class="cm.srOnly">t</h1>
    <span :title="cm.textSize('lg')">x</span>
  </div>
</template>
`,
      ),
    ).toEqual([
      'bg-background',
      'flex',
      'flex-col',
      'flex-nowrap',
      'items-stretch',
      'justify-start',
      'min-h-screen',
      'sr-only',
      'text-foreground',
      'text-lg',
    ])
  })

  it('reads an Angular component with an inline template, and an external one', () => {
    expect(
      classes(
        'row.component.ts',
        `import { Component } from '@angular/core'
import { getClassMap, type UIClassMap } from '@molecule/app-ui'
@Component({
  selector: 'mol-row',
  template: \`
    <div [class]="cm.cn(cm.page, cm.flex({ direction: 'col' }))">
      <h1 [class]="cm().srOnly">t</h1>
      <span [className]="cm().sp('p', 2)">x</span>
    </div>
  \`,
})
export class RowComponent {
  cm(): UIClassMap {
    return getClassMap()
  }
}
`,
      ),
    ).toEqual([
      'bg-background',
      'flex',
      'flex-col',
      'flex-nowrap',
      'items-stretch',
      'justify-start',
      'min-h-screen',
      'p-2',
      'sr-only',
      'text-foreground',
    ])
    // A template in its own file has no script: the class binding's attribute names the member.
    expect(
      classes(
        'row.component.html',
        `<div [class]="cm.cn(cm().page, cm().flex({ direction: 'col' }))"></div>\n`,
      ),
    ).toEqual([
      'bg-background',
      'flex',
      'flex-col',
      'flex-nowrap',
      'items-stretch',
      'justify-start',
      'min-h-screen',
      'text-foreground',
    ])
  })

  it('names a member of a class binding by its name alone, whatever holds it', () => {
    expect(classes('row.component.html', `<div [class]="styles.card"></div>\n`)).toEqual([
      'bg-surface',
      'border',
      'border-border',
      'rounded-lg',
      'shadow-sm',
      'text-foreground',
    ])
  })

  it('reads the uses a broken template expression has whole', () => {
    // The closing parenthesis is missing: what stands before it is still read.
    expect(
      classes(
        'Row.vue',
        `<script setup lang="ts">\nimport { getClassMap } from '@molecule/app-ui'\nconst cm = getClassMap()\n</script>\n\n<template>\n  <div :class="cm.cn(cm.flex, cm.sp('p', 4)">x</div>\n</template>\n`,
      ),
    ).toEqual(['flex', 'flex-nowrap', 'flex-row', 'items-stretch', 'justify-start', 'p-4'])
  })

  it('does not take the name of the map in a comment or a string of a template expression for a use', () => {
    expect(
      classes(
        'Row.vue',
        `<script setup lang="ts">\nimport { getClassMap } from '@molecule/app-ui'\nconst cm = getClassMap()\n</script>\n\n<template>\n  <div :class="cm.cn(cm.flex /* cm.gap(1) is next */, 'text cm.sp(2)')">x</div>\n</template>\n`,
      ),
    ).toEqual(['flex', 'flex-nowrap', 'flex-row', 'items-stretch', 'justify-start'])
  })
})

describe('a value the file does not write out', () => {
  it('stands for every value the member takes, when those can be listed', () => {
    same(classes('a.ts', `${SETUP}cm.textSize(size)\n`), [
      'text-xs',
      'text-sm',
      'text-base',
      'text-lg',
      'text-xl',
      'text-2xl',
      'text-3xl',
      'text-4xl',
      'text-5xl',
      'text-6xl',
      'text-7xl',
      'text-8xl',
      'text-9xl',
    ])
    const padding = classes('a.ts', `${SETUP}cm.sp('p', level)\n`)
    expect(padding).toHaveLength(SPACING_STEP_NAMES.length)
    expect(padding).not.toContain('-p-4')
    const margin = classes('a.ts', `${SETUP}cm.sp('m', level)\n`)
    expect(margin).toContain('-m-96')
    expect(margin).toContain('m-auto')
    same(
      classes('a.ts', `${SETUP}cm.gridColumns(count)\n`),
      Array.from({ length: 12 }, (_, index) => `grid-cols-${index + 1}`),
    )
    same(
      classes('a.ts', `${SETUP}cm.when({ on: state }).textColor('primary')\n`),
      [
        'hover',
        'focus',
        'focus-visible',
        'focus-within',
        'active',
        'disabled',
        'enabled',
        'open',
      ].map((state) => `${state}:text-primary`),
    )
    same(classes('a.ts', `${SETUP}cm.when({ from: breakpoint }).gridColumns(2)\n`), [
      'sm:grid-cols-2',
      'md:grid-cols-2',
      'lg:grid-cols-2',
      'xl:grid-cols-2',
    ])
    // Chained conditions come one after the other, in the order they were given.
    same(
      classes('a.ts', `${SETUP}cm.when({ on: 'hover' }).when({ dark: true }).bgColor('surface')\n`),
      ['hover:dark:bg-surface'],
    )
    expect(classes('a.ts', `${SETUP}cm.textColor(colour, 20)\n`)).toHaveLength(COLOR_NAMES.length)
  })

  it('is reported when the member has no list to give, with where the call is and what to write', () => {
    const used = read(
      'a.ts',
      `${SETUP}cm.opacity(value)\ncm.w({ px: width })\ncm.ring(thickness)\ncm.gridRows(rows)\n`,
    )
    same(used.classes, [
      'grid-rows-1',
      'grid-rows-2',
      'grid-rows-3',
      'grid-rows-4',
      'grid-rows-5',
      'grid-rows-6',
      'grid-rows-7',
      'grid-rows-8',
      'grid-rows-9',
      'grid-rows-10',
      'grid-rows-11',
      'grid-rows-12',
    ])
    expect(used.unseen.map(({ line }) => line)).toEqual([3, 4, 5])
    expect(used.unseen).toEqual([
      {
        line: 3,
        column: 1,
        written: 'cm.opacity(value)',
        fix: 'Write the value in the call, for example cm.opacity(50), or choose between a few values in the call. A value known only when the app runs is an inline style.',
      },
      {
        line: 4,
        column: 1,
        written: 'cm.w({ px: width })',
        fix: "Write the value in the call, for example cm.w('full'), or choose between a few values in the call. A value known only when the app runs is an inline style.",
      },
      {
        line: 5,
        column: 1,
        written: 'cm.ring(thickness)',
        fix: 'Write the value in the call, for example cm.ring(2), or choose between a few values in the call. A value known only when the app runs is an inline style.',
      },
    ])
  })

  it('is reported when the condition is not written in the call', () => {
    const used = read('a.ts', `${SETUP}cm.when(cond).bgColor('surface-container')\n`)
    expect(used.unseen).toEqual([
      {
        line: 3,
        column: 1,
        written: "cm.when(cond).bgColor('surface-container')",
        fix: "Write the condition in the call, for example cm.when({ on: 'hover' }).bgColor(…).",
      },
    ])
    // A custom pixel breakpoint or CSS-variable colour whose value is unknown at build time is
    // reported as unseen instead of silently falling back to the theme's scale steps.
    const dynamicWidth = read('b.ts', `${SETUP}cm.when({ from: { px: width } }).textSize('6xl')\n`)
    expect(dynamicWidth.classes).toEqual([])
    expect(dynamicWidth.unseen).toHaveLength(1)
    const dynamicVar = read('c.ts', `${SETUP}cm.bgColor({ var: token })\n`)
    expect(dynamicVar.classes).toEqual([])
    expect(dynamicVar.unseen).toHaveLength(1)
    // CSS-variable colour objects declared in the same file (for example inside a palette array
    // mapped into `cm.bgColor(c)`) are included alongside the theme colours for opaque variables.
    const mappedVars = read(
      'vars.tsx',
      `${SETUP}const SERIES = [{ var: '--chart-1' }, { var: '--chart-2', fallback: 'primary' }] as const\nSERIES.map((c) => cm.bgColor(c))\n`,
    )
    expect(mappedVars.unseen).toEqual([])
    expect(mappedVars.classes).toContain('bg-[var(--chart-1)]')
    expect(mappedVars.classes).toContain('bg-[var(--chart-2,var(--color-primary))]')
    // Two condition branches in a ternary produce the union of both branches, not their intersection.
    const branched = read(
      'd.ts',
      `${SETUP}cm.when(narrow ? { on: 'hover' } : { from: 'md' }).textColor('primary')\n`,
    )
    same(branched.classes, ['hover:text-primary', 'md:text-primary'])
    expect(branched.unseen).toEqual([])
  })

  it("gives the classes of an element's edge written in the call, and reports one held in a variable with the call that shows how it is written", () => {
    const used = read(
      'Card.tsx',
      `${SETUP}cm.enter()\ncm.when({ on: 'open' }).enter({ opacity: 0, side: 'bottom' })\ncm.exit(edge)\n`,
    )
    same(used.classes, [
      'animate-in',
      'open:animate-in',
      'open:fade-in-0',
      'open:slide-in-from-bottom-full',
    ])
    expect(used.unseen).toEqual([
      {
        line: 5,
        column: 1,
        written: 'cm.exit(edge)',
        fix: "Write the value in the call, for example cm.exit({ opacity: 0, side: 'right' }), or choose between a few values in the call. A value known only when the app runs is an inline style.",
      },
    ])
  })

  it('is not reported for a component helper, whose options the bond covers itself', () => {
    expect(
      classes(
        'a.ts',
        `${SETUP}cm.button({ size: size })\ncm.flex({ direction: dir })\ncm.grid({ cols: n })\n`,
      ),
    ).toEqual([])
  })

  it('is reported when the call would stand for too many values', () => {
    const used = read('a.ts', `${SETUP}cm.when({ on: state, group: group }).textColor(colour)\n`)
    expect(used.classes).toEqual([])
    expect(used.unseen.map(({ written }) => written)).toEqual([
      'cm.when({ on: state, group: group }).textColor(colour)',
    ])
    expect(used.unseen[0]?.fix).toBe(
      "This call would stand for more than 4096 classes. Narrow it, for example cm.textColor('primary').",
    )
    // The same call with one condition written out fits.
    expect(classes('a.ts', `${SETUP}cm.when({ on: state }).textColor(colour)\n`)).toHaveLength(
      8 * COLOR_NAMES.length,
    )
  })

  it('is not followed into a constant of a name the file also gives a parameter', () => {
    // `size` is 'lg' in `one` and a parameter in `two`: neither is read as the other.
    expect(
      classes(
        'a.ts',
        `${SETUP}function one() {\n  const size = 'lg'\n  return cm.textSize(size)\n}\nfunction two(size: number) {\n  return cm.textSize(size)\n}\n`,
      ),
    ).toHaveLength(13)
  })
})

describe('a colour, a font family or a style the app declares', () => {
  const app = appNamesIn([
    `declare module '@molecule/app-ui' {
  interface AppColors { accent: true }
  interface AppFonts { Inter: true, handwriting: true }
  interface AppStyles { 'dot-grid': true }
}`,
  ])
  const none = appNamesIn([])
  /**
   * Reads a file as the build does with what the app declares. What it gives is not kept for the
   * build's own test: a colour, a family or a style the app declares has CSS only in the app's
   * own stylesheet.
   */
  const readWith = (text: string, declared: AppNames): UsedClasses =>
    classesUsedIn('Card.tsx', `${SETUP}${text}`, {
      typescript: ts,
      classMap,
      app: declared,
    })
  const THEME_FAMILIES = [
    'font-body',
    'font-display',
    'font-headline',
    'font-label',
    'font-mono',
    'font-sans',
    'font-serif',
  ]

  it('is a class of its own when the call names a style the app defines', () => {
    expect(
      readWith("export const a = cm.when({ dark: true }).appStyle('dot-grid')\n", app),
    ).toEqual({
      classes: ['dark:dot-grid'],
      calls: [
        {
          line: 3,
          column: 18,
          member: 'appStyle',
          written: "cm.when({ dark: true }).appStyle('dot-grid')",
        },
      ],
      unseen: [],
    })
  })

  it('stands, with the theme’s families, for every family the app declares where the call does not write it', () => {
    const used = readWith(
      'export const a = (family: string) => cm.fontFamily(family as Parameters<typeof cm.fontFamily>[0])\n',
      app,
    )
    expect(used.unseen).toEqual([])
    same(used.classes, [...THEME_FAMILIES, "font-['Inter']", 'font-handwriting'])
  })

  it("is the theme's alone where the app declares no family", () => {
    const used = readWith(
      'export const a = (family: string) => cm.fontFamily(family as Parameters<typeof cm.fontFamily>[0])\n',
      none,
    )
    expect(used.unseen).toEqual([])
    same(used.classes, THEME_FAMILIES)
  })

  it("stands, with the table's colours, for every colour the app declares", () => {
    const text =
      'export const a = (tone: string) => cm.bgColor(tone as Parameters<typeof cm.bgColor>[0])\n'
    expect(readWith(text, app).classes).toContain('bg-accent')
    expect(readWith(text, none).classes).not.toContain('bg-accent')
  })

  it('is reported where a style is not written out and the app declares none, naming what to write', () => {
    const used = readWith('export const a = (name: string) => cm.appStyle(name)\n', none)
    expect(used.unseen).toHaveLength(1)
    expect(used.unseen[0]?.fix).toContain("for example appStyle('…')")
    // Where the app declares one, the example names it.
    expect(readWith('export const a = (name: string) => cm.appStyle(name)\n', app).unseen).toEqual(
      [],
    )
  })
})

describe('the Tailwind build', () => {
  const bond = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
  const require = createRequire(import.meta.url)
  const tailwind = dirname(require.resolve('tailwindcss/package.json'))
  /** `theme.css` without its safelist: only the classes under test make rules. */
  const theme = readFileSync(join(bond, 'theme.css'), 'utf8').replace(/^@source .*$/gm, '')

  it('knows every class the reading gave', async () => {
    const compiler = await compile(`@import "tailwindcss";\n${theme}\n`, {
      loadStylesheet: async (id: string, base: string) => {
        const path = id.startsWith('.') ? join(base, id) : join(tailwind, 'index.css')
        return { path, base: dirname(path), content: readFileSync(path, 'utf8') }
      },
    })
    const withRule = new Set(
      [...compiler.build([...all]).matchAll(/\.((?:[\w-]|\\.)+)/g)].map((match) =>
        match[1].replace(/\\(.)/g, '$1'),
      ),
    )
    expect(all.size).toBeGreaterThan(100)
    expect([...all].filter((className) => !withRule.has(className))).toEqual([])
  })
})
