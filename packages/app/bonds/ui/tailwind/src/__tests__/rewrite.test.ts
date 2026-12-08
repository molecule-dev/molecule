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
import { callSource, classCallOf, classCallSource, classListCalls } from '../rewrite.js'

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

  it('gives nothing for a class the interface does not express', () => {
    // `prose` is not `cm.prose`: that member is a whole list of classes for prose content.
    for (const token of [
      'chart-tooltip',
      'bg-accent',
      'emerald-500',
      'bg-[not-a-colour]',
      'after:absolute',
      'prose',
      'hover:sr-only',
      'p-',
      '',
    ])
      expect(classCallSource(token), token).toBeNull()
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
    expect(classListCalls('bg-surface chart-tooltip after:absolute')).toEqual({
      calls: ["cm.bgColor('surface')"],
      unread: ['chart-tooltip', 'after:absolute'],
    })
  })

  it('reads an empty list as no calls', () => {
    expect(classListCalls('  ')).toEqual({ calls: [], unread: [] })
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
        classCallOf(token, undefined, () => false),
        token,
      ).toBeNull()
    }
  })

  it('is read under its conditions too', () => {
    const says = (_written: string, emitted: string) => emitted === 'hover:bg-white/5'
    expect(classCallSource('hover:bg-white/[0.05]', undefined, says)).toBe(
      "cm.when({ on: 'hover' }).bgColor('white', 5)",
    )
  })
})
