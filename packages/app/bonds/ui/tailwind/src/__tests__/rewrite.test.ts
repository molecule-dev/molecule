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

  it('gives nothing for a class the interface does not express', () => {
    // `prose` is not `cm.prose`: that member is a whole list of classes for prose content.
    for (const token of [
      'chart-tooltip',
      'bg-accent',
      'emerald-500',
      'text-[var(--muted)]',
      'after:absolute',
      'prose',
      'hover:sr-only',
      'p-',
      '',
    ])
      expect(classCallSource(token), token).toBeNull()
  })

  it('gives nothing for a class only some other member happens to return', () => {
    // A component's class string is that component's, not a style primitive to reuse.
    const own = classMap.transactionsTableDateCell
    expect(own).toBe('text-slate-500')
    expect(classCallSource(own)).toBeNull()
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
