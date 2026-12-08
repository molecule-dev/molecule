// @vitest-environment jsdom
/**
 * Proves that `@molecule/app-ui-react-native` elements (`Box`, `Pressable`,
 * `Text`) render cleanly against a pure-JS `StyleSheet` bond (`viewStyle` /
 * `textStyle` from `splitForNative`) with zero Tailwind or NativeWind classes.
 *
 * @module
 */

import { act, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { createEchoClassMap, setClassMap, type UIClassMap } from '@molecule/app-ui'

import { Box } from '../elements/Box.js'
import { Pressable } from '../elements/Pressable.js'
import { Text } from '../elements/Text.js'

interface CapturedProps {
  children?: ReactNode
  className?: string
  style?: unknown
  onPress?: () => void
}

const { view, press, nativeText } = vi.hoisted(() => ({
  view: vi.fn<(props: CapturedProps) => ReactNode>(({ children }) => (
    <div data-rn="view">{children}</div>
  )),
  press: vi.fn<(props: CapturedProps) => ReactNode>(({ children }) => (
    <div data-rn="pressable">{children}</div>
  )),
  nativeText: vi.fn<(props: CapturedProps) => ReactNode>(({ children }) => (
    <span data-rn="text">{children}</span>
  )),
}))

vi.mock('react-native', () => ({
  Platform: { OS: 'ios', select: ({ default: value }: { default: unknown }) => value },
  View: view,
  Pressable: press,
  Text: nativeText,
  useWindowDimensions: () => ({ width: 390 }),
}))

/** Minimal pure-JS native bond emitting zero Tailwind/NativeWind class strings. */
function makeNativeBond(): UIClassMap {
  const viewMap = new Map<string, Record<string, unknown>>([
    ['rn:card', { backgroundColor: '#ffffff', borderRadius: 12, padding: 16 }],
    [
      'rn:btn',
      { backgroundColor: '#4070e0', paddingHorizontal: 16, paddingVertical: 8, borderRadius: 6 },
    ],
  ])
  const textMap = new Map<string, Record<string, unknown>>([
    ['rn:root', { color: '#18181b', fontSize: 16, lineHeight: 24 }],
    ['rn:btn-label', { color: '#ffffff', fontSize: 14, fontWeight: '600' }],
    ['rn:heading', { color: '#111827', fontSize: 20, fontWeight: '700' }],
  ])

  return createEchoClassMap({
    nativeRootText: 'rn:root',
    nativeButtonText: '',
    splitForNative(className: string, inheritedText = '') {
      const viewStyle: Record<string, unknown> = {}
      const textStyle: Record<string, unknown> = {}
      const textTokens: string[] = []
      for (const tok of inheritedText.split(/\s+/).filter(Boolean)) {
        const ts = textMap.get(tok)
        if (ts) {
          Object.assign(textStyle, ts)
          textTokens.push(tok)
        }
      }
      for (const tok of className.split(/\s+/).filter(Boolean)) {
        const vs = viewMap.get(tok)
        if (vs) Object.assign(viewStyle, vs)
        const ts = textMap.get(tok)
        if (ts) {
          Object.assign(textStyle, ts)
          textTokens.push(tok)
        }
      }
      const w = typeof textStyle.fontWeight === 'string' ? Number(textStyle.fontWeight) : null
      return {
        view: '',
        text: textTokens.join(' '),
        display: null,
        lines: null,
        weight: w,
        viewStyle: Object.keys(viewStyle).length ? viewStyle : undefined,
        textStyle: Object.keys(textStyle).length ? textStyle : undefined,
      }
    },
  })
}

/** Flattens React Native style arrays into one plain object (later entries win). */
function flattenStyle(style: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  const visit = (item: unknown): void => {
    if (!item || typeof item !== 'object') return
    if (Array.isArray(item)) {
      for (const entry of item) visit(entry)
    } else {
      Object.assign(out, item)
    }
  }
  visit(style)
  return out
}

describe('react-native-ui with a non-Tailwind StyleSheet bond', () => {
  let host: HTMLDivElement
  let root: Root

  beforeEach(() => {
    vi.clearAllMocks()
    setClassMap(makeNativeBond())
    host = document.createElement('div')
    document.body.append(host)
    root = createRoot(host)
  })

  afterEach(() => {
    act(() => root.unmount())
    host.remove()
  })

  it('applies split.viewStyle and split.textStyle across Box, Pressable, and inherited Text with zero className', () => {
    act(() => {
      root.render(
        <Box as="section" className="rn:card" style={{ marginTop: 8 }}>
          <Text as="h2" className="rn:heading">
            Dashboard
          </Text>
          <Pressable as="button" className="rn:btn rn:btn-label" style={{ borderRadius: 20 }}>
            Save
          </Pressable>
        </Box>,
      )
    })

    // Box gets pure native viewStyle + inline style override, and no className.
    expect(view.mock.calls.length).toBeGreaterThanOrEqual(1)
    const boxProps = view.mock.calls[0]![0]
    expect(boxProps.className ?? '').toBe('')
    expect(flattenStyle(boxProps.style)).toMatchObject({
      backgroundColor: '#ffffff',
      borderRadius: 12,
      padding: 16,
      marginTop: 8,
    })

    // Pressable gets pure native viewStyle with inline borderRadius winning over bond default.
    expect(press).toHaveBeenCalledTimes(1)
    const pressProps = press.mock.calls[0]![0]
    expect(pressProps.className ?? '').toBe('')
    expect(flattenStyle(pressProps.style)).toMatchObject({
      backgroundColor: '#4070e0',
      paddingHorizontal: 16,
      paddingVertical: 8,
      borderRadius: 20,
    })

    // Both the explicit <Text> heading and the auto-wrapped Pressable text run receive pure native textStyle.
    const textCalls = nativeText.mock.calls.map(([props]) => props)
    const headingProps = textCalls.find(
      (p) => flattenStyle(p.style).fontSize === 20 && flattenStyle(p.style).fontWeight === '700',
    )
    expect(headingProps).toBeDefined()
    expect(flattenStyle(headingProps?.style)).toMatchObject({
      color: '#111827',
      fontSize: 20,
      fontWeight: '700',
    })
    const btnRunProps = textCalls.find(
      (p) =>
        flattenStyle(p.style).color === '#ffffff' && flattenStyle(p.style).fontWeight === '600',
    )
    expect(btnRunProps).toBeDefined()
    expect(flattenStyle(btnRunProps?.style)).toMatchObject({
      color: '#ffffff',
      fontSize: 14,
      fontWeight: '600',
    })
    expect(host.textContent).toContain('Dashboard')
    expect(host.textContent).toContain('Save')
  })
})
