import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import * as ts from 'typescript'
import { describe, expect, it } from 'vitest'

import type { UIClassMap } from '@molecule/app-ui'

import { classMap } from '../classMap.js'
import { classesUsedIn } from '../usage.js'

/** The class names one `@source inline(…)` list line stands for: `{a,b}` is a choice and `{1..96}` a range. */
const expand = (text: string): string[] => {
  const group = /\{([^{}]+)\}/.exec(text)
  if (!group) return text.split(' ')
  const range = /^(\d+)\.\.(\d+)$/.exec(group[1])
  const options = range
    ? Array.from({ length: Number(range[2]) - Number(range[1]) + 1 }, (_, i) =>
        String(Number(range[1]) + i),
      )
    : group[1].split(',')
  return options.flatMap((option) => expand(text.replace(group[0], option)))
}

describe('classMap', () => {
  it('should implement UIClassMap interface', () => {
    const cm: UIClassMap = classMap
    expect(cm).toBeDefined()
  })

  describe('hiddenBelow() / hiddenFrom()', () => {
    it('hide below / from a breakpoint with literal classes the scanner can see', () => {
      expect(classMap.hiddenBelow('md')).toBe('max-md:hidden')
      expect(classMap.hiddenFrom('md')).toBe('md:hidden')
      expect(classMap.hiddenBelow('xl')).toBe('max-xl:hidden')
      expect(classMap.hiddenFrom('sm')).toBe('sm:hidden')
      const source = readFileSync(
        join(dirname(fileURLToPath(import.meta.url)), '..', 'classMap.ts'),
        'utf8',
      )
      for (const bp of ['sm', 'md', 'lg', 'xl']) {
        expect(source).toContain(`'max-${bp}:hidden'`)
        expect(source).toContain(`'${bp}:hidden'`)
      }
    })
  })

  describe('statusDotNeutral', () => {
    it('is the background of a colour the theme defines, so a neutral status dot is visible', () => {
      // A neutral kind has no tone of its own, and a background of a colour the theme does not
      // define renders nothing.
      const theme = readFileSync(
        join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'theme.css'),
        'utf8',
      )
      const colour = /^bg-(.+)$/.exec(classMap.statusDotNeutral)?.[1]
      expect(colour).toBeDefined()
      expect(theme).toContain(`--color-${colour}:`)
    })
  })

  describe('cn()', () => {
    it('should merge class strings', () => {
      const result = classMap.cn('foo', 'bar')
      expect(result).toContain('foo')
      expect(result).toContain('bar')
    })

    it('should filter falsy values', () => {
      const result = classMap.cn('foo', false, null, undefined, 'bar')
      expect(result).toBe('foo bar')
    })

    it('should handle empty call', () => {
      const result = classMap.cn()
      expect(result).toBe('')
    })
  })

  describe('button()', () => {
    it('should return classes with default options', () => {
      const result = classMap.button()
      expect(result).toBeTruthy()
      expect(typeof result).toBe('string')
      expect(classMap.cn(classMap.button({ size: 'sm' }))).toContain('leading-normal')
      expect(classMap.cn(classMap.button({ size: 'md' }))).toContain('leading-normal')
      expect(classMap.cn(classMap.button({ size: 'lg' }))).toContain('leading-normal')
    })

    it('should map generic variant "solid" to Tailwind default', () => {
      const result = classMap.button({ variant: 'solid' })
      expect(result).toContain('bg-primary')
    })

    it('should map variant "outline" to transparent background', () => {
      const result = classMap.button({ variant: 'outline' })
      expect(result).toContain('bg-transparent')
    })

    it('should map variant "ghost"', () => {
      const result = classMap.button({ variant: 'ghost' })
      expect(result).toContain('hover:bg-surface-secondary')
    })

    it('should map variant "link"', () => {
      const result = classMap.button({ variant: 'link' })
      expect(result).toContain('underline')
    })

    it('should map color "error" to danger variant', () => {
      const result = classMap.button({ color: 'error' })
      expect(result).toContain('bg-error')
    })

    it('should map color "secondary"', () => {
      const result = classMap.button({ color: 'secondary' })
      expect(result).toContain('bg-secondary')
    })

    it('should color override variant', () => {
      const result = classMap.button({ variant: 'solid', color: 'error' })
      expect(result).toContain('bg-error')
    })

    it('should keep icon-only ghost buttons borderless and backgroundless while preserving tinted text buttons', () => {
      const ghostIconPrimary = classMap.button({ variant: 'ghost', size: 'icon', color: 'primary' })
      expect(ghostIconPrimary).toContain('bg-transparent')
      expect(ghostIconPrimary).not.toContain('bg-primary')
      expect(ghostIconPrimary).not.toContain('border ')

      const ghostIconError = classMap.button({ variant: 'ghost', size: 'icon', color: 'error' })
      expect(ghostIconError).toContain('bg-transparent')
      expect(ghostIconError).toContain('text-error-text')
      expect(ghostIconError).not.toContain('bg-error/25')
      expect(ghostIconError).not.toContain('border ')

      const textOutlinePrimary = classMap.button({
        variant: 'outline',
        color: 'primary',
        size: 'sm',
      })
      expect(textOutlinePrimary).toContain('bg-primary/25')
      expect(textOutlinePrimary).toContain('border')

      const textGhostError = classMap.button({ variant: 'ghost', color: 'error', size: 'sm' })
      expect(textGhostError).toContain('bg-error/25')
      expect(textGhostError).toContain('border')
    })

    it('should map size "xs" to small', () => {
      const result = classMap.button({ size: 'xs' })
      expect(result).toContain('h-[26px]')
    })

    it('should map size "xl" to large', () => {
      const result = classMap.button({ size: 'xl' })
      expect(result).toContain('h-10')
    })

    it('should add w-full when fullWidth is true', () => {
      const result = classMap.button({ fullWidth: true })
      expect(result).toContain('w-full')
    })
  })

  describe('input()', () => {
    it('should return default input classes (left-aligned, visible placeholder)', () => {
      const result = classMap.input()
      expect(result).toContain('border')
      expect(result).toContain('text-left')
      expect(result).not.toContain('text-center')
      expect(result).not.toContain('placeholder:opacity-0')
    })

    it('should return error variant when error is true', () => {
      const result = classMap.input({ error: true })
      expect(result).toContain('border-b-error')
    })

    it('should map size', () => {
      const sm = classMap.input({ size: 'xs' })
      const md = classMap.input({ size: 'md' })
      const lg = classMap.input({ size: 'xl' })
      expect(sm).toContain('h-[40px]')
      expect(md).toContain('h-[45px]')
      expect(lg).toContain('h-[55px]')
    })

    it('should reserve top padding when hasLabel is true', () => {
      expect(classMap.input({ size: 'sm', hasLabel: true })).toContain('pt-[16px]')
      expect(classMap.input({ size: 'md', hasLabel: true })).toContain('pt-[18px]')
      expect(classMap.input({ size: 'lg', hasLabel: true })).toContain('pt-[22px]')
    })

    it('should support explicit alignment overrides', () => {
      expect(classMap.input({ align: 'center' })).toContain('text-center')
      expect(classMap.input({ align: 'right' })).toContain('text-right')
    })
  })

  describe('textarea()', () => {
    it('should return default textarea classes matching input typography and alignment', () => {
      const result = classMap.textarea()
      expect(result).toContain('text-left')
      expect(result).toContain('text-[16px]')
      expect(result).toContain('leading-[22px]')
      expect(result).not.toContain('placeholder:opacity-0')
    })

    it('should return error variant', () => {
      const result = classMap.textarea({ error: true })
      expect(result).toContain('border-b-error')
    })

    it('should reserve top padding when hasLabel is true', () => {
      expect(classMap.textarea({ size: 'sm', hasLabel: true })).toContain('pt-[16px]')
      expect(classMap.textarea({ size: 'md', hasLabel: true })).toContain('pt-[18px]')
      expect(classMap.textarea({ size: 'lg', hasLabel: true })).toContain('pt-[22px]')
    })
  })

  describe('select()', () => {
    it('should return default select classes matching input geometry and alignment', () => {
      for (const size of ['sm', 'md', 'lg'] as const) {
        for (const hasLabel of [false, true] as const) {
          const inp = classMap.input({ size, hasLabel }).split(/\s+/)
          const sel = classMap.select({ size, hasLabel }).split(/\s+/)
          const ta = classMap.textarea({ size, hasLabel }).split(/\s+/)
          const fontCls = inp.find((c) => /^text-\[\d+px\]$/.test(c))
          const lineCls = inp.find((c) => /^leading-\[\d+px\]$/.test(c))
          const heightCls = inp.find((c) => /^h-\[\d+px\]$/.test(c))
          const ptCls = inp.find((c) => /^pt-\[\d+px\]$/.test(c))
          expect(sel).toContain(fontCls)
          expect(sel).toContain(lineCls)
          expect(sel).toContain(heightCls)
          expect(sel).toContain(ptCls)
          expect(sel).toContain('text-left')
          expect(ta).toContain(fontCls)
          expect(ta).toContain(lineCls)
          expect(ta).toContain('text-left')
          if (hasLabel) expect(ta).toContain(ptCls)
        }
      }
    })

    it('should return error variant', () => {
      const result = classMap.select({ error: true })
      expect(result).toContain('border-b-error')
    })

    it('should use auto height for multiple selects', () => {
      const result = classMap.select({ multiple: true })
      expect(result).toContain('h-auto')
      expect(result).not.toContain('h-[45px]')
    })

    it('should include text-align-last for centered and right-aligned selects', () => {
      expect(classMap.select({ align: 'center' })).toContain('text-center')
      expect(classMap.select({ align: 'center' })).toContain('[text-align-last:center]')
      expect(classMap.select({ align: 'right' })).toContain('text-right')
      expect(classMap.select({ align: 'right' })).toContain('[text-align-last:right]')
    })
  })

  describe('fieldLabelInside()', () => {
    it('should position top-left inside with pointer-events-none so the whole control stays clickable', () => {
      const result = classMap.fieldLabelInside()
      expect(result).toContain('absolute')
      expect(result).toContain('pointer-events-none')
      expect(result).toContain('uppercase')
      expect(result).toContain('peer-focus:text-primary')
    })

    it('should apply required and error modifiers', () => {
      expect(classMap.fieldLabelInside({ required: true })).toContain("after:content-['*'_/_'']")
      expect(classMap.fieldLabelInside({ error: true })).toContain('text-error')
    })
  })

  describe('checkbox()', () => {
    it('should return default checkbox classes', () => {
      const result = classMap.checkbox()
      expect(result).toBeTruthy()
    })

    it('should return error variant', () => {
      const result = classMap.checkbox({ error: true })
      expect(result).toContain('border-error')
    })
  })

  describe('radio()', () => {
    it('should return default radio classes', () => {
      const result = classMap.radio()
      expect(result).toBeTruthy()
    })

    it('should return error variant', () => {
      const result = classMap.radio({ error: true })
      expect(result).toContain('border-error')
    })
  })

  describe('switchBase() / switchTrack() / switchThumb()', () => {
    it('should return switch base, track, and thumb classes', () => {
      expect(classMap.switchBase()).toBeTruthy()
      expect(classMap.switchTrack()).toBeTruthy()
      expect(classMap.switchThumb()).toBeTruthy()
    })

    it('gives switchBase a transparent >=44x44px hit area and maps size on switchTrack', () => {
      expect(classMap.switchBase()).toContain('min-h-11')
      expect(classMap.switchBase()).toContain('min-w-11')
      expect(classMap.switchBase()).toContain('bg-transparent')
      const sm = classMap.switchTrack({ size: 'sm' })
      const lg = classMap.switchTrack({ size: 'lg' })
      expect(sm).toContain('h-5')
      expect(lg).toContain('h-7')
    })

    it('defaults switchBase and switchTrack to the expected classes', () => {
      const EXPECTED_SWITCH_BASE =
        'group peer relative inline-flex min-h-11 min-w-11 shrink-0 cursor-pointer items-center justify-center rounded-full bg-transparent focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-50'
      const EXPECTED_SWITCH_TRACK =
        'pointer-events-none inline-flex shrink-0 items-center rounded-full border-2 border-transparent shadow-sm transition-colors group-focus-visible:ring-2 group-focus-visible:ring-offset-2 data-[state=checked]:bg-primary data-[state=unchecked]:bg-foreground/45 group-focus-visible:ring-primary h-6 w-11'
      const tokens = (s: string): string[] => s.split(/\s+/).filter(Boolean).sort()
      expect(tokens(classMap.switchBase())).toEqual(tokens(EXPECTED_SWITCH_BASE))
      expect(tokens(classMap.switchTrack())).toEqual(tokens(EXPECTED_SWITCH_TRACK))
    })

    it('maps every ColorVariant to a distinct switchTrack class string', () => {
      const colors = ['primary', 'secondary', 'success', 'warning', 'error', 'info'] as const
      const results = colors.map((color) => classMap.switchTrack({ color }))
      expect(new Set(results).size).toBe(colors.length)
      expect(classMap.switchTrack({ color: 'success' })).toContain(
        'data-[state=checked]:bg-success',
      )
      expect(classMap.switchTrack({ color: 'error' })).toContain('data-[state=checked]:bg-error')
    })
  })

  describe('label()', () => {
    it('should return label classes', () => {
      expect(classMap.label()).toBeTruthy()
    })

    it('should add required indicator with empty accessible alt text', () => {
      const result = classMap.label({ required: true })
      expect(result).toContain("after:content-['*'_/_'']")
    })
  })

  describe('card()', () => {
    it('should return default card classes', () => {
      const result = classMap.card()
      expect(result).toContain('rounded-lg')
    })

    it('should map variant "elevated"', () => {
      const result = classMap.card({ variant: 'elevated' })
      expect(result).toContain('shadow-lg')
    })

    it('should map variant "ghost"', () => {
      const result = classMap.card({ variant: 'ghost' })
      expect(result).toContain('bg-transparent')
    })
  })

  describe('badge()', () => {
    it('should return default badge classes', () => {
      expect(classMap.badge()).toBeTruthy()
    })

    it('should map color "success"', () => {
      const result = classMap.badge({ variant: 'success' })
      expect(result).toContain('bg-success')
    })

    it('should map color "error"', () => {
      const result = classMap.badge({ variant: 'error' })
      expect(result).toContain('bg-error')
    })
  })

  describe('alert()', () => {
    it('should return default alert classes', () => {
      expect(classMap.alert()).toBeTruthy()
    })

    it('should map variant "error"', () => {
      const result = classMap.alert({ variant: 'error' })
      expect(result).toContain('bg-error-light')
    })

    it('should map variant "success"', () => {
      const result = classMap.alert({ variant: 'success' })
      expect(result).toContain('bg-success-light')
    })
  })

  describe('avatar()', () => {
    it('should return default avatar classes', () => {
      expect(classMap.avatar()).toContain('rounded-full')
    })

    it('should map 4-tier sizes', () => {
      const sm = classMap.avatar({ size: 'xs' })
      const xl = classMap.avatar({ size: 'xl' })
      expect(sm).toContain('h-8')
      expect(xl).toContain('h-16')
    })
  })

  describe('modal()', () => {
    it('should return modal classes', () => {
      expect(classMap.modal()).toBeTruthy()
    })

    it('should map size', () => {
      const sm = classMap.modal({ size: 'sm' })
      const lg = classMap.modal({ size: 'lg' })
      expect(sm).toContain('max-w-sm')
      expect(lg).toContain('max-w-2xl')
    })
  })

  describe('spinner()', () => {
    it('should return spinner classes', () => {
      expect(classMap.spinner()).toContain('animate-spin')
    })

    it('should map 4-tier sizes', () => {
      const sm = classMap.spinner({ size: 'sm' })
      const xl = classMap.spinner({ size: 'xl' })
      expect(sm).toContain('h-4')
      expect(xl).toContain('h-12')
    })
  })

  describe('toast()', () => {
    it('should return default toast classes', () => {
      expect(classMap.toast()).toBeTruthy()
    })

    it('should map variant "error"', () => {
      const result = classMap.toast({ variant: 'error' })
      expect(result).toContain('border-error')
    })
  })

  describe('separator()', () => {
    it('should return horizontal separator by default', () => {
      const result = classMap.separator()
      expect(result).toContain('w-full')
    })

    it('should return vertical separator', () => {
      const result = classMap.separator({ orientation: 'vertical' })
      expect(result).toContain('h-full')
    })
  })

  describe('accordion()', () => {
    it('should return accordion trigger classes', () => {
      expect(classMap.accordion()).toBeTruthy()
    })
  })

  describe('pagination()', () => {
    it('should return default pagination classes', () => {
      expect(classMap.pagination()).toBeTruthy()
    })

    it('should return active variant', () => {
      const result = classMap.pagination({ active: true })
      expect(result).toContain('border')
    })
  })

  describe('tabsList() / tabsTrigger() / tabsContent()', () => {
    // Order-independent token comparison: Tailwind utility classes don't
    // care about their position within the `class` attribute, only the CVA
    // concatenation order changed (base, then variant, then size) — not the
    // set of classes rendered for the pre-existing (now default) look.
    const tokens = (s: string): string[] => s.split(/\s+/).filter(Boolean).sort()

    it('tabsList() with no options reproduces the exact old hardcoded class SET', () => {
      const OLD_TABS_LIST =
        'inline-flex h-10 items-center justify-center rounded-md bg-surface-secondary p-1 text-foreground-secondary'
      expect(tokens(classMap.tabsList())).toEqual(tokens(OLD_TABS_LIST))
    })

    it('tabsTrigger() with no options reproduces the exact old hardcoded class SET', () => {
      const OLD_TABS_TRIGGER =
        'inline-flex items-center justify-center whitespace-nowrap rounded-sm px-3 py-1.5 text-sm font-medium ring-offset-background transition-all focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-offset-2 disabled:pointer-events-none disabled:opacity-50 data-[state=active]:bg-background data-[state=active]:text-foreground data-[state=active]:shadow-sm'
      expect(tokens(classMap.tabsTrigger())).toEqual(tokens(OLD_TABS_TRIGGER))
    })

    it('tabsContent() with no options reproduces the exact old hardcoded class SET', () => {
      const OLD_TABS_CONTENT =
        'mt-2 ring-offset-background focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-offset-2'
      expect(tokens(classMap.tabsContent())).toEqual(tokens(OLD_TABS_CONTENT))
    })

    it('tabsList differs across the 3 container shapes (soft/solid-rounded share one pill track — only the trigger differs between them)', () => {
      const line = classMap.tabsList({ variant: 'line' })
      const enclosed = classMap.tabsList({ variant: 'enclosed' })
      const softRounded = classMap.tabsList({ variant: 'soft-rounded' })
      const solidRounded = classMap.tabsList({ variant: 'solid-rounded' })
      expect(new Set([line, enclosed, softRounded]).size).toBe(3)
      expect(solidRounded).toBe(softRounded)
    })

    it('every tabsTrigger variant produces a distinct class string, each keying active state off data-[state=active]', () => {
      const variants = ['line', 'enclosed', 'soft-rounded', 'solid-rounded'] as const
      const results = variants.map((variant) => classMap.tabsTrigger({ variant }))
      expect(new Set(results).size).toBe(variants.length)
      for (const result of results) {
        expect(result).toContain('data-[state=active]:')
      }
    })

    it('tabsContent spacing differs across the 3 container shapes (soft/solid-rounded share spacing)', () => {
      const line = classMap.tabsContent({ variant: 'line' })
      const enclosed = classMap.tabsContent({ variant: 'enclosed' })
      const softRounded = classMap.tabsContent({ variant: 'soft-rounded' })
      const solidRounded = classMap.tabsContent({ variant: 'solid-rounded' })
      expect(new Set([line, enclosed, softRounded]).size).toBe(3)
      expect(solidRounded).toBe(softRounded)
    })

    it('tabsList/tabsTrigger size options produce distinct height/padding per size', () => {
      const sizes = ['xs', 'sm', 'md', 'lg', 'xl'] as const
      const listSizes = new Set(sizes.map((size) => classMap.tabsList({ size })))
      const triggerSizes = new Set(sizes.map((size) => classMap.tabsTrigger({ size })))
      // xs/sm collapse onto the same 3-tier Tailwind size (matching every
      // other resolver's size3Map), so only 3 distinct outputs are expected.
      expect(listSizes.size).toBe(3)
      expect(triggerSizes.size).toBe(3)
      expect(classMap.tabsTrigger({ size: 'lg' })).toContain('text-base')
      expect(classMap.tabsTrigger({ size: 'sm' })).toContain('text-xs')
    })
  })

  describe('static resolvers', () => {
    it('should return tooltip classes', () => {
      expect(classMap.tooltip()).toBeTruthy()
    })

    it('should return progress classes', () => {
      expect(classMap.progress()).toContain('overflow-hidden')
    })

    it('should return progressBar classes', () => {
      expect(classMap.progressBar()).toContain('bg-primary')
    })

    it('should return skeleton classes', () => {
      expect(classMap.skeleton()).toContain('animate-pulse')
    })
  })

  describe('layout resolvers', () => {
    it('should return container classes', () => {
      expect(classMap.container()).toContain('mx-auto')
    })

    it('should return flex classes', () => {
      expect(classMap.flex()).toContain('flex')
    })

    it('should return grid classes', () => {
      expect(classMap.grid()).toContain('grid')
    })

    it('should map flex options', () => {
      const result = classMap.flex({
        direction: 'col',
        align: 'center',
        justify: 'between',
        gap: 'md',
      })
      expect(result).toContain('flex-col')
      expect(result).toContain('items-center')
      expect(result).toContain('justify-between')
      expect(result).toContain('gap-4')
    })

    it('should map grid cols', () => {
      const result = classMap.grid({ cols: 3, gap: 'lg' })
      expect(result).toContain('grid-cols-3')
      expect(result).toContain('gap-6')
    })
  })

  describe('static class strings', () => {
    const staticProps: (keyof UIClassMap)[] = [
      'formError',
      'formHint',
      'cardHeader',
      'cardTitle',
      'cardDescription',
      'cardContent',
      'cardFooter',
      'alertTitle',
      'alertDescription',
      'avatarImage',
      'avatarFallback',
      'dialogOverlay',
      'dialogHeader',
      'dialogFooter',
      'dialogTitle',
      'dialogDescription',
      'dialogClose',
      'actionSheet',
      'actionSheetHeader',
      'dropdownContent',
      'dropdownItem',
      'dropdownSeparator',
      'dropdownLabel',
      'table',
      'tableHeader',
      'tableBody',
      'tableFooter',
      'tableRow',
      'tableHead',
      'tableCell',
      'tableCaption',
      'tooltipContent',
      'toastViewport',
      'toastTitle',
      'toastDescription',
      'toastClose',
      'toastAction',
      'accordionRoot',
      'accordionItem',
      'accordionContent',
      'accordionContentInner',
      'paginationRoot',
      'paginationContent',
      'paginationLink',
      'paginationPrevious',
      'paginationNext',
      'paginationEllipsis',
      'center',
      'srOnly',
      'notSrOnly',
      'surfaceSecondary',
      'textPrimary',
      'textSuccess',
      'textWarning',
      'borderB',
      'borderT',
      'borderR',
      'borderAll',
      'borderBPrimary',
      'bgErrorSubtle',
      'bgBorder',
      'textOnTone',
      'bgScrim',
    ]

    for (const prop of staticProps) {
      it(`should have non-empty "${prop}" string`, () => {
        const value = classMap[prop]
        expect(typeof value).toBe('string')
        expect(value as string).toBeTruthy()
      })
    }
  })

  describe('all UIClassMap properties are implemented', () => {
    it('should have no undefined properties', () => {
      const entries = Object.entries(classMap)
      for (const [key, value] of entries) {
        expect(value, `${key} should not be undefined`).not.toBeUndefined()
      }
    })
  })

  describe('touchTarget (WCAG 2.5.5)', () => {
    it('enforces a >=44px minimum height and width', () => {
      expect(classMap.touchTarget).toContain('min-h-[44px]')
      expect(classMap.touchTarget).toContain('min-w-[44px]')
    })

    it('scopes the minimum to coarse-pointer (touch) devices only', () => {
      // Every sizing token must carry the `pointer-coarse` variant so a
      // fine-pointer (mouse) desktop layout keeps its compact control sizing.
      for (const cls of classMap.touchTarget.split(/\s+/).filter(Boolean)) {
        expect(cls.startsWith('pointer-coarse:'), `${cls} must be coarse-pointer scoped`).toBe(true)
      }
    })
  })

  describe('semantic tone classes', () => {
    const TONES = ['primary', 'secondary', 'success', 'warning', 'error', 'info'] as const

    it('textTone() maps every tone to a text class naming that tone', () => {
      for (const tone of TONES) {
        expect(classMap.textTone(tone)).toBe(`text-${tone}`)
      }
    })

    it('bgTone() maps every tone to a solid bg class naming that tone', () => {
      for (const tone of TONES) {
        expect(classMap.bgTone(tone)).toBe(`bg-${tone}`)
      }
    })

    it('bgTone({ subtle: true }) returns the light tint, distinct from solid', () => {
      for (const tone of TONES) {
        const subtle = classMap.bgTone(tone, { subtle: true })
        expect(subtle).toBe(`bg-${tone}-light`)
        expect(subtle).not.toBe(classMap.bgTone(tone))
      }
    })

    it('borderTone() maps every tone to a border colour class naming that tone', () => {
      for (const tone of TONES) {
        expect(classMap.borderTone(tone)).toBe(`border-${tone}`)
      }
    })

    it('textOnTone is the inverse foreground text colour, bgScrim the overlay colour', () => {
      expect(classMap.textOnTone).toBe('text-foreground-inverse')
      expect(classMap.bgScrim).toBe('bg-overlay')
    })

    it('every tone class resolves to a --color-* token defined in the theme.css @theme', () => {
      // A tone class renders only if its colour token exists in the bond's
      // @theme block — bg-overlay shipped nothing before --color-overlay was
      // added there. Strip the utility prefix and require the token defined.
      const themeCss = readFileSync(
        join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'theme.css'),
        'utf8',
      )
      const defined = new Set([...themeCss.matchAll(/--color-([a-z0-9-]+):/g)].map((m) => m[1]))
      const classes = [
        ...TONES.flatMap((tone) => [
          classMap.textTone(tone),
          classMap.bgTone(tone),
          classMap.bgTone(tone, { subtle: true }),
          classMap.borderTone(tone),
        ]),
        classMap.textOnTone,
        classMap.bgScrim,
      ]
      for (const cls of classes) {
        expect(cls, `${cls} must be non-empty`).toBeTruthy()
        const token = cls.replace(/^(text|bg|border)-/, '')
        expect(defined.has(token), `${cls} needs --color-${token} in theme.css @theme`).toBe(true)
      }
    })
  })
})

describe('base.css @source inline safelist renders every cm.* dynamic value', () => {
  // cm.sp(side, scale) / cm.stack / cm.textSize / cm.fontWeight and the sizing
  // methods cm.w / cm.h / cm.minH / cm.minW / cm.maxW emit their value DIRECTLY (cm.sp('p',
  // 24) -> "p-24"). A dynamically-built class renders ONLY if Tailwind's JIT sees
  // it. A build that reads the app's calls hands Tailwind these classes; any other build
  // (PostCSS, the Tailwind CLI) has only the @source inline safelist in base.css, which is
  // the file such a build loads. If a value the TYPE admits is missing from the safelist,
  // the call type-checks but renders NOTHING. This compiles the REAL safelist with Tailwind
  // and asserts every class the resolvers can emit actually generates, so the safelist can't
  // silently drift behind the value ranges again. The value lists mirror the unions in
  // @molecule/app-ui; if one is wrong tsc fails here (the resolver args are typed).
  const SPACING = [
    0, 0.5, 1, 1.5, 2, 2.5, 3, 3.5, 4, 5, 6, 7, 8, 9, 10, 11, 12, 14, 16, 20, 24, 28, 32, 36, 40,
    44, 48, 52, 56, 60, 64, 72, 80, 96,
  ] as const
  const TEXT = [
    'xs',
    'sm',
    'base',
    'lg',
    'xl',
    '2xl',
    '3xl',
    '4xl',
    '5xl',
    '6xl',
    '7xl',
    '8xl',
    '9xl',
  ] as const
  const FONT = [
    'thin',
    'extralight',
    'light',
    'normal',
    'medium',
    'semibold',
    'bold',
    'extrabold',
    'black',
  ] as const
  const WIDTH = ['full', 'auto', 'screen', 'fit', '1/2', '1/3', '2/3', '1/4', '3/4'] as const
  const HEIGHT = ['full', 'screen', 'auto', '1/2', '1/3', '2/3', '1/4', '3/4'] as const
  const NUMERIC = [0, 0.5, 1.5, 2.5, 3.5, ...Array.from({ length: 96 }, (_v, i) => i + 1)]
  const MAXW = [
    'none',
    'xs',
    'sm',
    'md',
    'lg',
    'xl',
    '2xl',
    '3xl',
    '4xl',
    '5xl',
    '6xl',
    '7xl',
    'full',
    'screen-2xl',
  ] as const

  it('every cm.* dynamic class the resolvers emit is generated by the safelist', async () => {
    const dir = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
    // Only the @source inline safelist, of base.css and of the theme it imports —
    // build([]) below passes NO scanned candidates, so a class that renders came
    // SOLELY from the safelist.
    const safelist = ['theme.css', 'base.css']
      .flatMap((file) => [
        ...readFileSync(join(dir, file), 'utf8').matchAll(/@source inline\("[^"]*"\);/g),
      ])
      .map((m) => m[0])
      .join('\n')
    const { compile } = await import('@tailwindcss/node')
    const compiler = await compile(`@import "tailwindcss";\n${safelist}`, {
      base: dir,
      onDependency: () => {},
    })
    const css = compiler.build([])

    const classes = [
      ...SPACING.map((v) => classMap.sp('p', v)),
      ...SPACING.map((v) => classMap.stack(v)),
      ...TEXT.map((v) => classMap.textSize(v)),
      ...FONT.map((v) => classMap.fontWeight(v)),
      ...WIDTH.map((v) => classMap.w(v)),
      ...HEIGHT.map((v) => classMap.h(v)),
      ...HEIGHT.map((v) => classMap.minH(v)),
      ...WIDTH.map((v) => classMap.minW(v)),
      // Numeric sizes on the spacing scale (0–96, plus the half steps below 4).
      ...NUMERIC.flatMap((v) => [classMap.w(v), classMap.h(v), classMap.minW(v), classMap.minH(v)]),
      ...MAXW.map((v) => classMap.maxW(v)),
      // cm.gridRows(rows) → grid-rows-{rows}; Tailwind's default grid-rows range is
      // 1-6, which is exactly what the safelist covers.
      ...[1, 2, 3, 4, 5, 6].map((v) => classMap.gridRows(v)),
    ]
      // Some resolvers (cm.stack) return a MULTI-class string — check each class.
      .flatMap((s) => s.split(/\s+/))
      .filter(Boolean)
    // Tailwind escapes '.' and '/' in the generated selector (.p-0\.5, .h-1\/2).
    const esc = (c: string): string => '.' + c.replace(/[/.]/g, (m) => '\\' + m)
    const missing = [...new Set(classes)].filter((c) => !css.includes(esc(c)))
    expect(
      missing,
      `cm.* classes NOT rendered (missing from the safelist): ${missing.join(', ')}`,
    ).toEqual([])
  })

  it('adds nothing a build that reads the calls does not already have', () => {
    // @molecule/app-vite-config-default reads the app's calls and gives its stylesheet the
    // theme without this list. That is safe only while every class the list gives is one the
    // reading of a call gives too: for a value the file writes out, and for every value a member
    // takes when the file does not write it out.
    const dir = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
    const list = [
      ...readFileSync(join(dir, 'base.css'), 'utf8').matchAll(/@source inline\("([^"]*)"\);/g),
    ].flatMap((m) => expand(m[1]))
    const SIDES = ['p', 'px', 'py', 'pt', 'pb', 'pl', 'pr', 'm', 'mx', 'my', 'mt', 'mb', 'ml', 'mr']
    const word = (values: readonly string[]): string[] => values.map((v) => `'${v}'`)
    const calls = [
      ...SIDES.flatMap((side) => SPACING.map((v) => `cm.sp('${side}', ${v})`)),
      ...SPACING.map((v) => `cm.stack(${v})`),
      ...word(TEXT).map((v) => `cm.textSize(${v})`),
      ...word(FONT).map((v) => `cm.fontWeight(${v})`),
      ...word(WIDTH).map((v) => `cm.w(${v})`),
      ...word(HEIGHT).map((v) => `cm.h(${v})`),
      ...word(HEIGHT).map((v) => `cm.minH(${v})`),
      ...word(WIDTH).map((v) => `cm.minW(${v})`),
      ...NUMERIC.flatMap((v) => [`cm.w(${v})`, `cm.h(${v})`, `cm.minW(${v})`, `cm.minH(${v})`]),
      ...word(MAXW).map((v) => `cm.maxW(${v})`),
      ...[1, 2, 3, 4, 5, 6].map((v) => `cm.gridRows(${v})`),
    ]
    const used = classesUsedIn(
      'a.ts',
      "import { getClassMap } from '@molecule/app-ui'\nconst cm = getClassMap()\n" +
        calls.join('\n') +
        '\n',
      { typescript: ts, classMap },
    )
    expect(used.unseen).toEqual([])
    expect(list.filter((className) => !used.classes.includes(className))).toEqual([])
  })
})

describe('prose theme mapping', () => {
  // The typography plugin defaults every --tw-prose-* var to a LIGHT-THEME ink
  // (oklch(21%…)). Any one not re-mapped to a theme token renders near-invisible
  // in dark theme: `code`, `quotes` (blockquote text) and `kbd` shipped that way
  // (~1.2:1 on #0e0e0e) on molecule.dev package pages. pre-bg/pre-code and the
  // th/td borders are deliberately NOT mapped — their defaults read fine in both
  // themes — so this list is exactly the text-bearing vars that must map.
  const TEXT_BEARING_PROSE_VARS = [
    'body',
    'headings',
    'bold',
    'links',
    'bullets',
    'counters',
    'hr',
    'lead',
    'quotes',
    'quote-borders',
    'code',
    'captions',
    'kbd',
  ] as const

  it('maps every text-bearing --tw-prose-* var to a theme token', () => {
    for (const v of TEXT_BEARING_PROSE_VARS) {
      const overrides = [
        ...classMap.prose.matchAll(new RegExp(`\\[--tw-prose-${v}:([^\\]]+)\\]`, 'g')),
      ]
      expect(overrides, `--tw-prose-${v} must be mapped in cm.prose`).not.toHaveLength(0)
      for (const [, value] of overrides) {
        expect(value, `--tw-prose-${v} must use a theme token, got "${value}"`).toMatch(
          /^var\(--color-[a-z-]+\)$/,
        )
      }
    }
  })
})

describe('enter/exit animation utilities in theme.css', () => {
  it('expresses fade-in/out and zoom-in/out as unitless numbers so opacity interpolates smoothly in Chromium', () => {
    const themeCss = readFileSync(
      join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'theme.css'),
      'utf8',
    )
    for (const prop of [
      '--mol-enter-opacity',
      '--mol-exit-opacity',
      '--mol-enter-scale',
      '--mol-exit-scale',
    ]) {
      expect(themeCss).toContain(`${prop}: calc(--value(integer) / 100);`)
      expect(themeCss).not.toContain(`${prop}: calc(--value(integer) * 1%);`)
    }
  })
})

describe('accordion border color tokens', () => {
  it('uses border-border on accordion items and bordered triggers instead of bare currentColor borders', () => {
    expect(classMap.accordionItem).toContain('border-border')
    expect(classMap.accordion({ variant: 'bordered' })).toContain('border-border')
  })
})

describe('field background contrast', () => {
  it('paints input, textarea, select, and inside/floating labels with bg-input-background at rest', () => {
    expect(classMap.input()).toContain('bg-input-background')
    expect(classMap.textarea()).toContain('bg-input-background')
    expect(classMap.select()).toContain('bg-input-background')
    expect(classMap.fieldLabelInside()).toContain('bg-input-background')
    expect(classMap.floatingLabel).toContain('bg-input-background')
  })

  it('scopes --color-input-background inside .bg-surface in theme.css so fields never blend into modals, drawers, or cards', () => {
    const themeCss = readFileSync(
      join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'theme.css'),
      'utf8',
    )
    expect(themeCss).toContain('.bg-surface {\n  --color-input-background:')
    expect(themeCss).toContain("[data-mol-mode='dark'] .bg-surface {\n  --color-input-background:")
  })
})
