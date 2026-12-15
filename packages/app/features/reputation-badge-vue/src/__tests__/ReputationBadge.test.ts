// @vitest-environment jsdom
/**
 * Unit tests for the Vue `ReputationBadge` — a port of
 * `@molecule/app-reputation-badge-react/src/__tests__/ReputationBadge.test.tsx`:
 * the same test names and the same behavioral assertions, rendered with Vue in
 * jsdom and asserted on the markup the component produces.
 *
 * @module
 */

import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('@molecule/app-ui', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getClassMap: () => buildStubClassMap(),
}))

vi.mock('@molecule/app-vue', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useTranslation: () => ({
    t: (key: string, values?: Record<string, unknown>, opts?: { defaultValue?: string }) => {
      let s = opts?.defaultValue ?? key
      if (values) {
        for (const [k, v] of Object.entries(values)) {
          s = s.replaceAll(`{{${k}}}`, String(v))
        }
      }
      return s
    },
  }),
}))

vi.mock('@molecule/app-ui-vue', async (importOriginal) => {
  const { defineComponent, h } = await import('vue')
  const { getClassMap } = await import('@molecule/app-ui')
  return {
    ...(await importOriginal<Record<string, unknown>>()),
    Badge: defineComponent({
      name: 'Badge',
      props: { color: String },
      setup(props, { slots }) {
        const cm = getClassMap()
        return () =>
          h(
            'span',
            { 'data-testid': 'badge', 'data-color': props.color, class: cm.cn(cm.badge()) },
            slots.default?.(),
          )
      },
    }),
  }
})

import { createApp, defineComponent, h, type VNode } from 'vue'

import { getClassMap } from '@molecule/app-ui'

import { ReputationBadge } from '../ReputationBadge.js'
import type { ReputationBadgeProps, ReputationLevel } from '../types.js'

/**
 * Permissive ClassMap stub — `cn(...)` joins truthy strings; every other
 * accessed member returns its own key as a string token.
 *
 * @returns A stub ClassMap-like object suitable for tests.
 */
function buildStubClassMap(): Record<string, unknown> {
  const handler: ProxyHandler<Record<string, unknown>> = {
    get(_t, prop): unknown {
      if (prop === 'cn') {
        return (...classes: unknown[]) =>
          classes
            .flat()
            .filter((c) => typeof c === 'string' && c.length > 0)
            .join(' ')
      }
      const token = String(prop)
      const fn = (..._args: unknown[]): string => token
      return new Proxy(fn, {
        get(_target, key) {
          if (key === Symbol.toPrimitive || key === 'toString') return () => token
          return undefined
        },
      })
    },
  }
  return new Proxy({}, handler)
}

/** The mounted apps of the current test, torn down after it. */
const mounted: { unmount: () => void }[] = []

/**
 * Mount a {@link ReputationBadge} with these props.
 *
 * @param props - The component props.
 * @param slot - Optional default slot content.
 * @returns The mount host, whose first element child is the rendered root.
 */
function render(props: ReputationBadgeProps, slot?: () => VNode): HTMLElement {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const app = createApp(
    defineComponent({
      render: () => h(ReputationBadge, props, slot ? { default: slot } : undefined),
    }),
  )
  app.mount(host)
  mounted.push(app)
  return host
}

/**
 * The rendered tier chip.
 *
 * @param host - The mount host.
 * @returns The chip element.
 */
const chip = (host: HTMLElement): Element => host.querySelector('[data-testid="badge"]')!

/**
 * The rendered score element.
 *
 * @param host - The mount host.
 * @returns The score element.
 */
const scoreEl = (host: HTMLElement): Element | null =>
  host.querySelector('[data-mol-id="reputation-badge-score"]')

afterEach(() => {
  for (const app of mounted.splice(0)) app.unmount()
  document.body.innerHTML = ''
})

describe('<ReputationBadge>', () => {
  it('renders children and merges className in both reputation badge variants', () => {
    const child = () => h('span', 'Custom reputation')
    const compact = render({ score: 42, className: 'composed-badge' }, child).firstElementChild
    const cm = getClassMap()
    expect(compact?.className).toBe(`${cm.flex({ align: 'center', gap: 'xs' })} composed-badge`)
    expect(compact?.lastElementChild?.textContent).toBe('Custom reputation')

    const full = render({
      score: 42,
      variant: 'full',
      className: 'composed-badge',
      children: child(),
    }).firstElementChild
    expect(full?.className).toBe(`${cm.stack(1)} composed-badge`)
    expect(full?.lastElementChild?.textContent).toBe('Custom reputation')
  })

  describe('compact variant (default)', () => {
    it('renders the score and a level badge with tier color', () => {
      const container = render({ score: 1500 })
      const root = container.querySelector('[data-mol-id="reputation-badge"]')
      expect(root).not.toBeNull()
      expect(scoreEl(container)?.textContent).toBe('1.5k')
      expect(chip(container).textContent).toBe('Trusted')
      expect(chip(container).getAttribute('data-color')).toBe('primary')
    })

    it('renders a "newcomer" chip for scores below the threshold', () => {
      const container = render({ score: 42 })
      expect(chip(container).textContent).toBe('Newcomer')
      expect(chip(container).getAttribute('data-color')).toBe('secondary')
    })

    it('renders a "legend" chip for very large scores', () => {
      const container = render({ score: 50_000 })
      expect(chip(container).textContent).toBe('Legend')
      expect(chip(container).getAttribute('data-color')).toBe('warning')
    })

    it('honors an explicit level prop over the derived one', () => {
      const container = render({ score: 5, level: 'veteran' })
      expect(chip(container).textContent).toBe('Veteran')
      expect(chip(container).getAttribute('data-color')).toBe('success')
    })

    it('renders an out-of-contract level id through the fallback key', () => {
      const container = render({ score: 5, level: 'guru' as ReputationLevel })
      expect(chip(container).textContent).toBe('guru')
    })

    it('honors custom thresholds', () => {
      const container = render({
        score: 12,
        thresholds: { contributor: 10, trusted: 20, veteran: 30, legend: 40 },
      })
      expect(chip(container).textContent).toBe('Contributor')
    })

    it('produces an aria-label that includes both score and level', () => {
      const container = render({ score: 2500 })
      const root = container.querySelector('[data-mol-id="reputation-badge"]')
      expect(root?.getAttribute('aria-label')).toBe('2.5k reputation, Veteran')
    })

    it('formats raw integers without a suffix', () => {
      expect(scoreEl(render({ score: 42 }))?.textContent).toBe('42')
    })

    it('formats millions with an "m" suffix', () => {
      expect(scoreEl(render({ score: 1_250_000 }))?.textContent).toBe('1.3m')
    })

    it('strips a trailing .0 from compact thousands', () => {
      expect(scoreEl(render({ score: 2000 }))?.textContent).toBe('2k')
    })

    it('handles non-finite scores by rendering "0"', () => {
      expect(scoreEl(render({ score: Number.NaN }))?.textContent).toBe('0')
    })
  })

  describe('full variant', () => {
    it('renders a caption above the score row', () => {
      const container = render({ score: 1500, variant: 'full' })
      const root = container.querySelector('[data-mol-id="reputation-badge"]')
      expect(root).not.toBeNull()
      expect(root?.firstElementChild?.textContent).toBe('Reputation')
    })

    it('renders the score row inside the wrapper', () => {
      const container = render({ score: 1500, variant: 'full' })
      const row = container.querySelector('[data-mol-id="reputation-badge-row"]')
      expect(row).not.toBeNull()
      expect(scoreEl(container)?.textContent).toBe('1.5k')
    })
  })
})
