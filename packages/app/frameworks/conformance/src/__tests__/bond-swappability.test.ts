/**
 * Proves that UI components and the conformance stylesheet pipeline are
 * completely decoupled from Tailwind CSS: swapping the active {@link StyleBond}
 * from {@link tailwindStyleBond} to {@link plainCssStyleBond} produces working
 * interactive components with zero Tailwind classes and valid standard CSS.
 *
 * @module
 */

import '../ui/setup.js'
import { afterEach, describe, expect, it } from 'vitest'

import { getClassMap } from '@molecule/app-ui'

import { getStyleBond, installSharedBonds, setStyleBond } from '../ui/environment.js'
import { createNativeStylesheetBond } from '../ui/native-stylesheet-bond.js'
import { createPlainCssBond } from '../ui/plain-css-bond.js'
import { tailwindStyleBond } from '../ui/style-bond.js'
import { loadReferenceStylesheet, referenceStyles } from '../ui/stylesheet.js'
import { reactAdapter } from './react-adapter.js'

/** Recognizes raw Tailwind utility classes that must never appear under a non-Tailwind bond. */
const TAILWIND_CLASS_RE =
  /^(?:flex|inline-flex|grid|hidden|block|p|px|py|pt|pr|pb|pl|m|mx|my|mt|mr|mb|ml|gap|bg|text|border|rounded|w|h|items|justify|font)-/

afterEach(async () => {
  setStyleBond(tailwindStyleBond)
  await loadReferenceStylesheet(tailwindStyleBond)
})

describe('StyleBond swappability', () => {
  it('renders React UI components under plainCssStyleBond with zero Tailwind classes and valid CSS', async () => {
    const plainBond = createPlainCssBond()
    installSharedBonds(plainBond)
    expect(getStyleBond()).toBe(plainBond)
    await loadReferenceStylesheet(plainBond)

    const specs = [
      [
        'Button',
        {
          name: 'plain-css-button',
          props: { children: 'Save changes', variant: 'solid', color: 'primary', size: 'md' },
        },
      ],
      ['Card', { name: 'plain-css-card', props: { children: 'Card body' } }],
      ['Badge', { name: 'plain-css-badge', props: { children: 'Active', variant: 'success' } }],
      [
        'Alert',
        { name: 'plain-css-alert', props: { title: 'Notice', children: 'Saved', status: 'info' } },
      ],
      ['Separator', { name: 'plain-css-separator', props: { orientation: 'horizontal' } }],
      ['Input', { name: 'plain-css-input', props: { label: 'Email', placeholder: 'Email' } }],
      [
        'Select',
        {
          name: 'plain-css-select',
          props: { label: 'Plan', options: [{ value: 'pro', label: 'Pro' }] },
        },
      ],
      ['Textarea', { name: 'plain-css-textarea', props: { label: 'Bio' } }],
      [
        'Flex',
        {
          name: 'plain-css-flex',
          props: { direction: 'row', align: 'center', gap: 'md', children: 'Row' },
        },
      ],
      ['Grid', { name: 'plain-css-grid', props: { columns: 2, gap: 'md', children: 'Cell' } }],
    ] as const

    for (const [component, testCase] of specs) {
      const run = await reactAdapter.run(component, testCase)
      const snap = run.snapshots[0] ?? ''
      const classAttrs = [...snap.matchAll(/class="([^"]+)"/g)].map((m) => m[1]!)
      expect(classAttrs.length, `${component} should emit class attributes`).toBeGreaterThan(0)
      for (const attr of classAttrs) {
        for (const token of attr.split(/\s+/).filter(Boolean)) {
          expect(token).not.toMatch(TAILWIND_CLASS_RE)
        }
      }
    }

    // Verify the plain-CSS stylesheet resolves real computed styles in the DOM.
    const cm = getClassMap()
    const el = document.createElement('div')
    el.className = cm.cn(
      cm.flex({ direction: 'row', align: 'center', gap: 'md' }),
      cm.sp('p', 4),
      cm.bgColor('primary'),
      cm.cornerRadius('lg'),
    )
    document.body.append(el)

    const scope = referenceStyles(document)
    try {
      const cs = scope.computedStyle(el)
      expect(cs?.display).toBe('flex')
      expect(cs?.flexDirection).toBe('row')
      expect(cs?.alignItems).toBe('center')
      expect(cs?.padding).toBe('16px')
      expect(cs?.borderRadius).toBe('8px')
    } finally {
      scope.detach()
      el.remove()
    }

    // Verify stylesheet builder output contains zero Tailwind layers or directives.
    const build = await plainBond.loadStylesheet()
    const css = build(el.className.split(/\s+/))
    expect(css).not.toContain('@layer')
    expect(css).not.toContain('--tw-')
    expect(css).toContain('display: flex')
    expect(css).toContain('border-radius: 0.5rem')
  })

  it('produces identical semantic tokens for primitives across Tailwind and plain-CSS bonds', async () => {
    const plainBond = createPlainCssBond()
    const plainBuild = await plainBond.loadStylesheet()
    const twBuild = await tailwindStyleBond.loadStylesheet()

    const renderSample = (cm = getClassMap()): string =>
      cm.cn(
        cm.flex({ direction: 'col', gap: 'sm' }),
        cm.sp('p', 4),
        cm.cornerRadius('lg'),
        cm.textSize('sm'),
        cm.fontWeight('semibold'),
      )

    setStyleBond(plainBond)
    const plainClasses = renderSample()
    const plainCss = plainBuild(plainClasses.split(/\s+/))

    setStyleBond(tailwindStyleBond)
    const twClasses = renderSample()
    const twCss = twBuild(twClasses.split(/\s+/))

    expect(plainClasses).not.toBe(twClasses)
    expect(plainCss).toContain('flex-direction: column')
    expect(twCss).toContain('flex-direction: column')
    expect(plainCss).toContain('font-weight: 600')
    expect(twCss).toContain('font-weight:')
  })

  it('splits classes into pure JS ViewStyle and TextStyle objects under createNativeStylesheetBond', () => {
    const nativeBond = createNativeStylesheetBond()
    const classes = nativeBond.cn(
      nativeBond.flex({ direction: 'row', align: 'center', gap: 3 }),
      nativeBond.sp('px', 4),
      nativeBond.sp('py', 2),
      nativeBond.bgColor('primary'),
      nativeBond.cornerRadius('lg'),
      nativeBond.textColor('on-primary'),
      nativeBond.textSize('sm'),
      nativeBond.fontWeight('semibold'),
    )

    // No Tailwind utility names appear in the emitted tokens.
    for (const token of classes.split(/\s+/).filter(Boolean)) {
      expect(token).toMatch(/^rn:/)
      expect(token).not.toMatch(TAILWIND_CLASS_RE)
    }

    const split = nativeBond.splitForNative?.(classes, nativeBond.nativeRootText ?? '')
    expect(split).toBeDefined()
    expect(split?.view).toBe('')
    expect(split?.display).toBe('flex')
    expect(split?.weight).toBe(600)
    expect(split?.viewStyle).toEqual({
      display: 'flex',
      flexDirection: 'row',
      alignItems: 'center',
      gap: 12,
      paddingHorizontal: 16,
      paddingVertical: 8,
      backgroundColor: '#4070e0',
      borderRadius: 8,
    })
    expect(split?.textStyle).toEqual({
      fontSize: 14,
      lineHeight: 20,
      color: '#ffffff',
      fontWeight: '600',
    })
  })
})
