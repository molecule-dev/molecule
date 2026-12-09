// @vitest-environment jsdom
import { act, createElement, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { setClassMap } from '@molecule/app-ui'
import { classMap } from '@molecule/app-ui-tailwind'

vi.mock('react-native', () => {
  interface Props {
    className?: string
    style?: unknown
    testID?: string
    children?: ReactNode
  }
  const toStyle = (style: unknown): Record<string, unknown> => {
    if (!style) return {}
    if (Array.isArray(style)) return Object.assign({}, ...style.map(toStyle))
    return typeof style === 'object' ? (style as Record<string, unknown>) : {}
  }
  const View = ({ className, style, testID, children }: Props) =>
    createElement('div', { className, style: toStyle(style), 'data-testid': testID }, children)
  const Text = ({ className, style, testID, children }: Props) =>
    createElement('span', { className, style: toStyle(style), 'data-testid': testID }, children)
  class AnimatedValue {
    value: number
    constructor(v: number) {
      this.value = v
    }
  }
  return {
    Platform: { OS: 'web' },
    View,
    Text,
    Animated: {
      Value: AnimatedValue,
      View,
      loop: () => ({ start: () => {}, stop: () => {} }),
      sequence: () => ({}),
      timing: () => ({}),
    },
  }
})

import { FormField } from '../components/Form.js'
import { SkeletonText } from '../components/Skeleton.js'

describe('FormField and SkeletonText React parity', () => {
  let host: HTMLDivElement

  beforeEach(() => {
    setClassMap(classMap)
    host = document.createElement('div')
    document.body.appendChild(host)
  })

  afterEach(() => {
    host.remove()
  })

  it('FormField wraps a control in inputWrapper with a bottom margin and no extra div', async () => {
    const root = createRoot(host)
    await act(async () => {
      root.render(
        createElement(FormField, { label: 'Email', hint: 'Hint text', required: true }, 'Control'),
      )
    })
    const wrapper = host.firstElementChild as HTMLElement
    expect(wrapper.className).toContain(classMap.inputWrapper)
    expect(wrapper.className).toContain(classMap.sp('mb', 4))
    expect(wrapper.querySelector('div')).toBeNull()
    expect(wrapper.textContent).toContain('Email')
    expect(wrapper.textContent).toContain('Control')
    expect(wrapper.textContent).toContain('Hint text')
    await act(async () => root.unmount())
  })

  it('SkeletonText renders 16px lines with 60% trailing line and flex column gap', async () => {
    const root = createRoot(host)
    await act(async () => {
      root.render(createElement(SkeletonText, { lines: 3, testId: 'sk-text' }))
    })
    const container = host.querySelector('[data-testid="sk-text"]') as HTMLElement
    expect(container.className).toContain(classMap.flex({ direction: 'col', gap: 'sm' }))
    const lines = Array.from(container.children) as HTMLElement[]
    expect(lines).toHaveLength(3)
    expect(lines[0].style.height).toBe('16px')
    expect(lines[0].style.width).toBe('100%')
    expect(lines[2].style.height).toBe('16px')
    expect(lines[2].style.width).toBe('60%')
    await act(async () => root.unmount())
  })
})
