/**
 * Tests for reading a class back into the call that returns it: every call, made on the real
 * class map, gives back the class it was read from, with the conditions that class writes.
 *
 * @module
 */

import { describe, expect, it } from 'vitest'

import { classMap } from '../classMap.js'
import { emitPrimitive, type ParsedPrimitive, parsePrimitive, sampleCalls } from '../primitives.js'
import { PRIMITIVE_SPECS } from '../primitiveSpecs.js'
import {
  callSource,
  classCallOf,
  classCallSource,
  classListCalls,
  DRAWS_NOTHING,
  foldClassPhrases,
} from '../rewrite.js'

/** What a call returns through the real class map. */
function emitted(call: ParsedPrimitive): unknown {
  const view = Object.keys(call.condition).length ? classMap.when(call.condition) : classMap
  const member: unknown = Reflect.get(view, call.method)
  return typeof member === 'function' ? member(...call.args) : member
}

describe('classCallSource', () => {
  it('writes the call as a component writes it, with the conditions the class writes', () => {
    expect(classCallSource('p-4')).toBe("cm.sp('p', 4)")
    expect(classCallSource('hover:bg-primary/10')).toBe(
      "cm.when({ on: 'hover' }).bgColor('primary', 10)",
    )
    expect(classCallSource('md:py-3')).toBe("cm.when({ from: 'md' }).sp('py', 3)")
    expect(classCallSource('dark:text-primary')).toBe(
      "cm.when({ dark: true }).textColor('primary')",
    )
    // A value the table takes as an argument is read too.
    expect(classCallSource('text-[18px]')).toBe('cm.textSize({ px: 18 })')
    expect(classCallSource('-top-1/5')).toBe("cm.offset('top', '-1/5')")
  })

  it('writes a member that is a class of its own without calling it, under a condition too', () => {
    expect(classCallSource('tabular-nums')).toBe('cm.tabularNumbers')
    expect(classCallSource('antialiased')).toBe('cm.antialiased')
    expect(classCallSource('truncate')).toBe('cm.textTruncate')
    expect(classCallSource('appearance-none')).toBe('cm.appearance')
    expect(classCallSource('sr-only')).toBe('cm.srOnly')
    expect(classCallSource('dark:antialiased')).toBe('cm.when({ dark: true }).antialiased')
  })

  it('writes the option a required argument stands for when the class leaves its value out', () => {
    expect(classCallSource('rounded')).toBe("cm.cornerRadius('default')")
    expect(classCallSource('rounded-t')).toBe("cm.cornerRadius('default', 'top')")
    expect(classCallSource('resize')).toBe("cm.resize('both')")
  })

  it('leaves out an optional argument the class leaves out', () => {
    expect(classCallSource('shadow')).toBe('cm.shadow()')
    expect(classCallSource('border-b')).toBe("cm.borderWidth(undefined, 'bottom')")
    expect(classCallSource('border-error/50')).toBe("cm.borderColor('error', undefined, 50)")
  })

  it('reads a colour of the standard palette', () => {
    expect(classCallSource('bg-emerald-500')).toBe("cm.bgColor('emerald-500')")
    expect(classCallSource('text-slate-400/70')).toBe("cm.textColor('slate-400', 70)")
    expect(classCallSource('border-indigo-500')).toBe("cm.borderColor('indigo-500')")
    expect(classCallSource('to-emerald-500')).toBe("cm.gradientTo('emerald-500')")
    // A colour's name on its own is no class.
    expect(classCallSource('emerald-500')).toBeNull()
  })

  it('reads a colour the app adds when the caller passes the names its workspace knows', () => {
    const colours = new Set(['accent', 'on-accent', 'bg-secondary'])
    expect(classCallSource('bg-accent', colours)).toBe("cm.bgColor('accent')")
    expect(classCallSource('hover:bg-accent/90', colours)).toBe(
      "cm.when({ on: 'hover' }).bgColor('accent', 90)",
    )
    expect(classCallSource('text-on-accent', colours)).toBe("cm.textColor('on-accent')")
    expect(classCallSource('focus:ring-accent', colours)).toBe(
      "cm.when({ on: 'focus' }).ringColor('accent')",
    )
    // Without the names nothing is read; and a word that is no colour of the workspace never is.
    expect(classCallSource('bg-accent')).toBeNull()
    expect(classCallSource('bg-notacolour', colours)).toBeNull()
    expect(classCallSource('text-not-a-colour', colours)).toBeNull()
  })

  it('reads a colour a class reads from a CSS variable', () => {
    expect(classCallSource('bg-[var(--chart-color)]')).toBe("cm.bgColor({ var: '--chart-color' })")
    expect(classCallSource('bg-[var(--panel)]/60')).toBe("cm.bgColor({ var: '--panel' }, 60)")
    expect(classCallSource('text-[var(--video-text-muted)]')).toBe(
      "cm.textColor({ var: '--video-text-muted' })",
    )
    expect(classCallSource('from-[var(--brand-from)]')).toBe(
      "cm.gradientFrom({ var: '--brand-from' })",
    )
    // The type written out in brackets changes nothing.
    expect(classCallSource('border-[color:var(--color-border)]')).toBe(
      "cm.borderColor({ var: '--color-border' })",
    )
    expect(classCallSource('border-t-[var(--line)]')).toBe(
      "cm.borderColor({ var: '--line' }, 'top')",
    )
    expect(classCallSource('hover:text-[var(--link)]')).toBe(
      "cm.when({ on: 'hover' }).textColor({ var: '--link' })",
    )
  })

  it('reads a colour with the colour shown where its variable names nothing', () => {
    expect(classCallSource('text-[var(--color-on-warning,#2a1c00)]')).toBe(
      "cm.textColor({ var: '--color-on-warning', fallback: '#2a1c00' })",
    )
    expect(classCallSource('bg-[var(--color-surface-container-lowest,white)]')).toBe(
      "cm.bgColor({ var: '--color-surface-container-lowest', fallback: 'white' })",
    )
    // A variable as that colour is not one the call takes: the class is left as it is.
    expect(classCallSource('bg-[var(--color-journal-bg,var(--mol-color-surface))]')).toBeNull()
  })

  it("reads the conditions of a named group, of children of one kind, of a width of the app's own, and of the class that wins", () => {
    expect(classCallSource('group-hover/reaction:text-primary')).toBe(
      "cm.when({ group: 'hover', name: 'reaction' }).textColor('primary')",
    )
    expect(classCallSource('[&_button]:min-h-[44px]')).toBe(
      "cm.when({ descendants: 'button' }).minH({ px: 44 })",
    )
    expect(classCallSource('[&>button]:rounded-lg')).toBe(
      "cm.when({ children: 'button' }).cornerRadius('lg')",
    )
    expect(classCallSource('min-[480px]:text-6xl')).toBe(
      "cm.when({ from: { px: 480 } }).textSize('6xl')",
    )
    expect(classCallSource('hover:text-5xl!')).toBe(
      "cm.when({ on: 'hover', important: true }).textSize('5xl')",
    )
    // A selector that is no condition of this interface is left unread.
    expect(classCallSource('[&_summary::-webkit-details-marker]:hidden')).toBeNull()
    expect(classCallSource('[&>a:first-child]:mr-4')).toBeNull()
  })

  it('reads a gradient by the side it runs to, with a stop at a share of a whole, and a picture', () => {
    expect(
      classCallSource(
        'bg-[linear-gradient(to_bottom_right,var(--color-primary),var(--color-error))]',
      ),
    ).toBe(
      "cm.bgGradient({ to: 'bottom-right', stops: [{ color: 'primary' }, { color: 'error' }] })",
    )
    expect(
      classCallSource(
        'bg-[image:linear-gradient(160deg,var(--color-background)_0%,color-mix(in_oklab,var(--color-primary)_8%,transparent)_100%)]',
      ),
    ).toBe(
      "cm.bgGradient({ angle: 160, stops: [{ color: 'background', at: 0 }, { color: 'primary', alpha: 8, at: 100 }] })",
    )
    expect(classCallSource("bg-[url('https://example.com/a.png')]")).toBe(
      "cm.bgImage('https://example.com/a.png')",
    )
  })

  it('gives nothing for a class the interface does not express', () => {
    // `prose` is not `cm.prose`: that member is a whole list of classes for prose content.
    for (const token of [
      'chart-tooltip',
      'bg-accent',
      'emerald-500',
      'bg-[not-a-colour]',
      'after:prose',
      'prose',
      'hover:sr-only',
      'p-',
      '',
      // An effect of the app's own, and a font family the caller does not know the app declares.
      'hide-scrollbar',
      "font-['Inter']",
    ])
      expect(classCallSource(token), token).toBeNull()
  })

  it('reads the parts before and after the content, several states at once, and text to show', () => {
    expect(classCallSource('after:absolute')).toBe(
      "cm.when({ part: 'after' }).position('absolute')",
    )
    expect(classCallSource("after:content-['']")).toBe("cm.when({ part: 'after' }).content('')")
    expect(classCallSource('peer-checked:after:translate-x-full')).toBe(
      "cm.when({ peer: 'checked', part: 'after' }).translateX('full')",
    )
    expect(classCallSource('disabled:hover:translate-y-0')).toBe(
      "cm.when({ on: ['disabled', 'hover'] }).translateY(0)",
    )
    expect(classCallSource('rtl:peer-checked:after:-translate-x-full')).toBe(
      "cm.when({ rtl: true, peer: 'checked', part: 'after' }).translateX('-full')",
    )
    expect(classCallSource('print:hidden')).toBe("cm.when({ print: true }).display('hidden')")
    expect(classCallSource('[&>*]:min-w-0')).toBe('cm.when({ children: true }).minW(0)')
    expect(classCallSource('marker:text-primary')).toBe(
      "cm.when({ part: 'marker' }).textColor('primary')",
    )
  })

  it('reads a shadow described by its parts, and a colour at a share of a whole', () => {
    const vouches = () => true
    expect(classCallSource('shadow-[0_12px_40px_rgba(15,15,35,0.06)]')).toBe(
      'cm.shadow({ x: 0, y: 12, blur: 40, color: { rgb: [15, 15, 35], alpha: 0.06 } })',
    )
    expect(classCallSource('focus:shadow-[inset_0_0_0_2px_rgba(75,8,201,0.4)]')).toBe(
      "cm.when({ on: 'focus' }).shadow({ inset: true, x: 0, y: 0, blur: 0, spread: 2, color: { rgb: [75, 8, 201], alpha: 0.4 } })",
    )
    expect(
      classCallSource(
        'shadow-[0_8px_30px_-10px_color-mix(in_srgb,var(--color-primary)_55%,transparent)]',
      ),
    ).toBe("cm.shadow({ x: 0, y: 8, blur: 30, spread: -10, color: 'primary', alpha: 55 })")
    // The build writes a colour at a share as a mix towards transparent in another space: read
    // only where the caller's own build says the two are one rule.
    expect(
      classCallSource(
        'bg-[color-mix(in_srgb,var(--color-primary)_10%,transparent)]',
        undefined,
        vouches,
      ),
    ).toBe("cm.bgColor({ var: '--color-primary' }, 10)")
    expect(
      classCallSource('bg-[color-mix(in_srgb,var(--color-primary)_10%,transparent)]'),
    ).toBeNull()
    expect(classCallSource('text-[#1a1a2e]')).toBe("cm.textColor('#1a1a2e')")
    expect(classCallSource('rounded-[4px_16px_16px_16px]')).toBe(
      "cm.cornerRadii({ 'top-left': { px: 4 }, 'top-right': { px: 16 }, 'bottom-right': { px: 16 }, 'bottom-left': { px: 16 } })",
    )
    expect(classCallSource('lg:grid-cols-[1fr_320px]')).toBe(
      "cm.when({ from: 'lg' }).gridTemplate([{ fr: 1 }, { px: 320 }])",
    )
    expect(classCallSource('scroll-mt-8')).toBe("cm.scrollMargin(8, 'top')")
    expect(classCallSource('pl-[30px]')).toBe("cm.sp('pl', { px: 30 })")
    expect(classCallSource('w-11/12')).toBe("cm.w('11/12')")
    expect(classCallSource('font-[200]')).toBe('cm.fontWeight(200)')
    expect(classCallSource('bg-[linear-gradient(135deg,var(--a),var(--b))]')).toBe(
      "cm.bgGradient({ angle: 135, stops: [{ color: { var: '--a' } }, { color: { var: '--b' } }] })",
    )
  })

  it('reads a font family and a style the app declares when the caller passes their names', () => {
    const app = { fonts: new Set(['Inter', 'handwriting']), styles: new Set(['dot-grid']) }
    expect(classCallSource("font-['Inter']", undefined, undefined, app)).toBe(
      "cm.fontFamily('Inter')",
    )
    expect(classCallSource('font-handwriting', undefined, undefined, app)).toBe(
      "cm.fontFamily('handwriting')",
    )
    expect(classCallSource('dark:dot-grid', undefined, undefined, app)).toBe(
      "cm.when({ dark: true }).appStyle('dot-grid')",
    )
    // Without the names nothing is read.
    expect(classCallSource("font-['Inter']")).toBeNull()
    expect(classCallSource('dot-grid')).toBeNull()
  })

  it("reads a class under another spelling when told the app's own build gives both one rule", () => {
    const vouches = () => true
    expect(classCallSource('[font-family:var(--font-sans)]', undefined, vouches)).toBe(
      "cm.fontFamily('sans')",
    )
    expect(classCallSource('flex-shrink-0', undefined, vouches)).toBe('cm.flexShrink(0)')
    // Without that word, the spelling is left alone.
    expect(classCallSource('[font-family:var(--font-sans)]')).toBeNull()
  })

  it('reads a class a component member also returns as the style primitive whose class it is', () => {
    // The call named is the primitive's, found through the table; never the component's member.
    expect(classMap.transactionsTableDateCell).toBe('text-slate-500')
    expect(classCallSource('text-slate-500')).toBe("cm.textColor('slate-500')")
  })
})

describe('callSource', () => {
  it('gives nothing for a call that leaves out an argument the interface requires and no option stands for', () => {
    expect(callSource({ method: 'display', args: [], condition: {} })).toBeNull()
  })
})

describe('classCallOf', () => {
  it('gives back the class it read, for every value the table enumerates', () => {
    let read = 0
    for (const spec of Object.values(PRIMITIVE_SPECS)) {
      for (const args of sampleCalls(spec)) {
        const token = emitPrimitive(spec, args)
        if (!token) continue
        const call = classCallOf(token)
        expect(call, token).not.toBeNull()
        if (!call) continue
        expect(emitted(call), token).toBe(token)
        read++
      }
    }
    expect(read).toBeGreaterThan(100)
  })

  it('reads the same class the table reads as a primitive', () => {
    for (const token of ['bg-surface', 'text-primary', 'p-4', 'flex-1', 'rounded-full']) {
      expect(classCallOf(token), token).not.toBeNull()
      expect(parsePrimitive(token), token).not.toBeNull()
    }
  })

  it('reads no class the real map does not return for the call', () => {
    expect(classCallOf('p-04')).toBeNull()
    expect(classCallOf('p-4 ')).toBeNull()
  })
})

describe('classListCalls', () => {
  it('reads a class list into the calls that return exactly its classes, in order', () => {
    expect(classListCalls('bg-surface rounded-xl hover:bg-primary/10')).toEqual({
      calls: [
        "cm.bgColor('surface')",
        "cm.cornerRadius('xl')",
        "cm.when({ on: 'hover' }).bgColor('primary', 10)",
      ],
      unread: [],
    })
  })

  it('splits a list on any run of whitespace', () => {
    expect(classListCalls(' p-4\n  flex\tgap-4 ')).toEqual({
      calls: ["cm.sp('p', 4)", "cm.display('flex')", 'cm.gap(4)'],
      unread: [],
    })
  })

  it('leaves a class the interface does not express unread, and reads the rest', () => {
    expect(classListCalls('bg-surface chart-tooltip before:prose')).toEqual({
      calls: ["cm.bgColor('surface')"],
      unread: ['chart-tooltip', 'before:prose'],
    })
  })

  it('reads an empty list as no calls', () => {
    expect(classListCalls('  ')).toEqual({ calls: [], unread: [] })
  })

  it('reads the classes a member returns as several of them as its one call, where they all stand in the list', () => {
    // In either order, where the first of them stood; a class no browser in use honours goes with them.
    expect(
      foldClassPhrases([
        'flex',
        '[-ms-overflow-style:none]',
        '[&::-webkit-scrollbar]:hidden',
        'p-4',
        '[scrollbar-width:none]',
      ]),
    ).toEqual(['flex', '[scrollbar-width:none] [&::-webkit-scrollbar]:hidden', 'p-4'])
    expect(classCallSource('[scrollbar-width:none] [&::-webkit-scrollbar]:hidden')).toBe(
      'cm.hideScrollbar',
    )
    expect(
      classListCalls(
        'overflow-x-auto [-ms-overflow-style:none] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden',
      ),
    ).toEqual({ calls: ["cm.overflow('auto', 'x')", 'cm.hideScrollbar'], unread: [] })
    // Half of them is no phrase: each class is left to its own reading.
    expect(foldClassPhrases(['flex', '[scrollbar-width:none]'])).toEqual([
      'flex',
      '[scrollbar-width:none]',
    ])
    expect(foldClassPhrases(['flex', '[-ms-overflow-style:none]'])).toEqual([
      'flex',
      '[-ms-overflow-style:none]',
    ])
  })

  it("reads an element's edge as the one call that returns its classes, its parts in the order the member writes them", () => {
    // Where the animation stood; the classes after it under its condition are the parts of the edge.
    expect(foldClassPhrases(['p-4', 'animate-in', 'zoom-in-95', 'fade-in-0', 'flex'])).toEqual([
      'p-4',
      'animate-in fade-in-0 zoom-in-95',
      'flex',
    ])
    expect(classCallSource('animate-in fade-in-0 zoom-in-95')).toBe(
      'cm.enter({ opacity: 0, scale: 95 })',
    )
    expect(classCallSource('animate-in fade-in-0 slide-in-from-bottom-full')).toBe(
      "cm.enter({ opacity: 0, side: 'bottom' })",
    )
    expect(classCallSource('animate-in')).toBe('cm.enter()')
    expect(classCallSource('animate-out fade-out-80 slide-out-to-right-full')).toBe(
      "cm.exit({ opacity: 80, side: 'right' })",
    )
    // Under one condition, each class as it stood.
    expect(classListCalls('open:animate-in open:fade-in-0')).toEqual({
      calls: ["cm.when({ on: 'open' }).enter({ opacity: 0 })"],
      unread: [],
    })
    expect(classCallSource('animate-in! fade-in-0!')).toBe(
      'cm.when({ important: true }).enter({ opacity: 0 })',
    )
    expect(classCallSource('hover:animate-in')).toBe("cm.when({ on: 'hover' }).enter()")
    // A class of another kind ends the edge, and so does the second class of one part.
    expect(foldClassPhrases(['animate-in', 'fade-in-0', 'p-4', 'zoom-in-95'])).toEqual([
      'animate-in fade-in-0',
      'p-4',
      'zoom-in-95',
    ])
    expect(foldClassPhrases(['animate-in', 'fade-in-0', 'fade-in-50'])).toEqual([
      'animate-in fade-in-0',
      'fade-in-50',
    ])
    // A part under another condition is no part of the edge, and neither is a share no edge takes.
    expect(foldClassPhrases(['hover:animate-in', 'fade-in-0'])).toEqual([
      'hover:animate-in',
      'fade-in-0',
    ])
    expect(foldClassPhrases(['animate-in', 'fade-in-150'])).toEqual(['animate-in', 'fade-in-150'])
  })
})

describe('a class under another spelling', () => {
  /** Says two class names are one rule where the second is the first with its older name left out. */
  const sameRule = (written: string, emitted: string): boolean =>
    written === emitted ||
    written.replace(/^flex-/, '') === emitted ||
    written === `z-[${emitted.slice(2)}]`

  it('is read as the call for the spelling the table writes, when the build says the two are one rule', () => {
    expect(classCallSource('flex-grow', undefined, sameRule)).toBe('cm.flexGrow()')
    expect(classCallSource('flex-shrink-0', undefined, sameRule)).toBe('cm.flexShrink(0)')
    expect(classCallSource('z-[60]', undefined, sameRule)).toBe('cm.zIndex(60)')
    expect(classListCalls('flex-grow z-[60]', undefined, sameRule)).toEqual({
      calls: ['cm.flexGrow()', 'cm.zIndex(60)'],
      unread: [],
    })
  })

  it('is left unread without that answer, or when the build says the two are different rules', () => {
    for (const token of ['flex-grow', 'flex-shrink-0', 'z-[60]']) {
      expect(classCallSource(token), token).toBeNull()
      expect(
        classCallSource(token, undefined, () => false),
        token,
      ).toBeNull()
      expect(
        classCallSource(token, undefined, () => false),
        token,
      ).toBeNull()
    }
  })

  it('is read for the spellings the flagship apps still wrote, where the build says so, and left unread where it does not', () => {
    const one = () => true
    const spellings: readonly [string, string][] = [
      ['grayscale-[0.3]', 'cm.grayscale(30)'],
      ['-rotate-[60deg]', 'cm.rotate(-60)'],
      ['auto-rows-fr', 'cm.gridAutoTracks({ min: 0, max: { fr: 1 } })'],
      ['[overflow-wrap:anywhere]', "cm.wordBreak('anywhere')"],
      ['!text-sm', "cm.when({ important: true }).textSize('sm')"],
      [
        'shadow-[0_8px_30px_rgb(0,0,0,0.04)]',
        'cm.shadow({ x: 0, y: 8, blur: 30, color: { rgb: [0, 0, 0], alpha: 0.04 } })',
      ],
    ]
    for (const [token, call] of spellings) {
      expect(classCallSource(token, undefined, one), token).toBe(call)
      expect(
        classCallSource(token, undefined, () => false),
        token,
      ).toBeNull()
      expect(classCallSource(token), token).toBeNull()
    }
  })

  it('is read under its conditions too', () => {
    const says = (_written: string, emitted: string) => emitted === 'hover:bg-white/5'
    expect(classCallSource('hover:bg-white/[0.05]', undefined, says)).toBe(
      "cm.when({ on: 'hover' }).bgColor('white', 5)",
    )
  })

  it('is read with a minus moved from the front of the class into its value in brackets', () => {
    // As the Tailwind build writes them: the same value, negated, where the class says it.
    const intoBrackets = (written: string, emitted: string): boolean =>
      emitted === written.replace(/-(.+?)-\[/, '$1-[-')
    expect(classCallSource('-top-[10%]', undefined, intoBrackets)).toBe(
      "cm.offset('top', { percent: -10 })",
    )
    expect(classCallSource('-left-[27px]', undefined, intoBrackets)).toBe(
      "cm.offset('left', { px: -27 })",
    )
    expect(classCallSource('hover:-translate-y-[1px]', undefined, intoBrackets)).toBe(
      "cm.when({ on: 'hover' }).translateY({ px: -1 })",
    )
    // Without the build's answer it is a class of its own, which no call returns.
    expect(classCallSource('-top-[10%]')).toBeNull()
    expect(classCallSource('hover:-translate-y-[1px]')).toBeNull()
  })

  it('is read with a text in double quotes as the same text in single ones', () => {
    const quotes = (written: string, emitted: string): boolean =>
      emitted === written.replace('"', "'").replace('"', "'")
    expect(classCallSource('after:content-[""]', undefined, quotes)).toBe(
      "cm.when({ part: 'after' }).content('')",
    )
    expect(classCallSource('after:content-[""]')).toBeNull()
  })
})

describe('classes that draw nothing', () => {
  it('are the three switches of Tailwind 3, which no call returns', () => {
    expect([...DRAWS_NOTHING].sort()).toEqual(['backdrop-filter', 'filter', 'transform'])
    for (const token of DRAWS_NOTHING) expect(classCallSource(token), token).toBeNull()
    // A switch with an effect of its own is not one of them: it lifts the element onto its own layer.
    expect(DRAWS_NOTHING).not.toContain('transform-gpu')
    // The primitives the switches turned on in Tailwind 3 are calls of their own in Tailwind 4.
    expect(classCallSource('rotate-45')).toBe('cm.rotate(45)')
    expect(classCallSource('blur-sm')).toBe("cm.blur('sm')")
  })
})
