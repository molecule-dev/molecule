import { describe, expect, it } from 'vitest'

import { MAX_FRAMES, parseStackFrames } from '../stack.js'

describe('parseStackFrames', () => {
  it('parses a V8 (Chrome) stack, oldest call first', () => {
    const stack = [
      'TypeError: Cannot read properties of undefined (reading "id")',
      '    at renderOrder (https://app.example.com/assets/index-abc.js:120:15)',
      '    at async submit (https://app.example.com/assets/index-abc.js:88:3)',
      '    at new Checkout (https://app.example.com/assets/index-abc.js:40:9)',
      '    at https://app.example.com/assets/index-abc.js:10:1',
    ].join('\n')

    expect(parseStackFrames(stack)).toEqual([
      {
        filename: 'https://app.example.com/assets/index-abc.js',
        function: '?',
        lineno: 10,
        colno: 1,
        in_app: true,
      },
      {
        filename: 'https://app.example.com/assets/index-abc.js',
        function: 'new Checkout',
        lineno: 40,
        colno: 9,
        in_app: true,
      },
      {
        filename: 'https://app.example.com/assets/index-abc.js',
        function: 'submit',
        lineno: 88,
        colno: 3,
        in_app: true,
      },
      {
        filename: 'https://app.example.com/assets/index-abc.js',
        function: 'renderOrder',
        lineno: 120,
        colno: 15,
        in_app: true,
      },
    ])
  })

  it('reports the calling script for V8 eval frames', () => {
    const frames = parseStackFrames(
      'Error: x\n    at eval (eval at load (https://app.example.com/a.js:5:7), <anonymous>:1:1)',
    )
    expect(frames).toEqual([
      {
        filename: 'https://app.example.com/a.js',
        function: 'eval',
        lineno: 5,
        colno: 7,
        in_app: true,
      },
    ])
  })

  it('parses Firefox / Safari stacks including eval frames and anonymous functions', () => {
    const stack = [
      'renderOrder@https://app.example.com/a.js:120:15',
      'load@https://app.example.com/a.js line 5 > eval:1:2',
      '@https://app.example.com/a.js:10:1',
      'forEach@[native code]',
    ].join('\n')

    expect(parseStackFrames(stack)).toEqual([
      { filename: '[native code]', function: 'forEach', in_app: false },
      {
        filename: 'https://app.example.com/a.js',
        function: '?',
        lineno: 10,
        colno: 1,
        in_app: true,
      },
      { filename: 'https://app.example.com/a.js', function: 'load', lineno: 5, in_app: true },
      {
        filename: 'https://app.example.com/a.js',
        function: 'renderOrder',
        lineno: 120,
        colno: 15,
        in_app: true,
      },
    ])
  })

  it('marks dependency, native and extension frames as not in-app', () => {
    const frames = parseStackFrames(
      [
        'Error: x',
        '    at dep (https://app.example.com/node_modules/lib/index.js:1:1)',
        '    at Array.map (native)',
        '    at ext (chrome-extension://abcdef/content.js:2:2)',
        '    at <anonymous>',
      ].join('\n'),
    )
    expect(frames.map((frame) => frame.in_app)).toEqual([false, false, false, false])
  })

  it('ignores the V8 message line even when it contains an @', () => {
    const frames = parseStackFrames(
      'Error: mail ada@example.com failed\n    at send (https://app.example.com/a.js:3:4)',
    )
    expect(frames).toHaveLength(1)
    expect(frames[0].function).toBe('send')
  })

  it('ignores message-like lines in Gecko mode', () => {
    expect(parseStackFrames('Error: mail ada@example.com failed')).toEqual([])
  })

  it('keeps only the innermost frames when the stack is very deep', () => {
    const lines = ['RangeError: Maximum call stack size exceeded']
    for (let depth = 1; depth <= 200; depth++) {
      lines.push(`    at recurse${depth} (https://app.example.com/a.js:${depth}:1)`)
    }
    const frames = parseStackFrames(lines.join('\n'))
    expect(frames).toHaveLength(MAX_FRAMES)
    // The crashing frame (first line of the stack) is last.
    expect(frames[frames.length - 1].function).toBe('recurse1')
    expect(frames[0].function).toBe(`recurse${MAX_FRAMES}`)
  })

  it('skips absurdly long lines and returns [] for an empty stack', () => {
    expect(parseStackFrames(`Error\n    at ${'x'.repeat(2000)} (https://a/b.js:1:1)`)).toEqual([])
    expect(parseStackFrames('')).toEqual([])
    expect(parseStackFrames(undefined)).toEqual([])
  })

  it('parses a real V8 stack from this runtime', () => {
    const frames = parseStackFrames(new Error('here').stack)
    expect(frames.length).toBeGreaterThan(0)
    expect(frames[frames.length - 1].filename).toContain('stack.test.ts')
  })
})
