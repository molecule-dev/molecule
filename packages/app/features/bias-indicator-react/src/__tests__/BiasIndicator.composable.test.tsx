// @vitest-environment jsdom

/**
 * Composability of `<BiasIndicator>`: the `children` a consumer composes at the
 * end of the indicator, and the `className` it merges onto the root. The same
 * tests run against every framework's port (`check-framework-conformance` holds
 * the titles equal).
 *
 * @module
 */

import { cleanup, render } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'

// A permissive ClassMap proxy: `cn(...)` joins truthy strings; every other
// accessed member returns its name as a class token.
vi.mock('@molecule/app-ui', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getClassMap: () => {
    const handler: ProxyHandler<Record<string, unknown>> = {
      get(_t, prop) {
        if (prop === 'cn') {
          return (...cls: unknown[]) =>
            cls
              .flat(Infinity)
              .filter((c) => typeof c === 'string' && c.length > 0)
              .join(' ')
        }
        const token = String(prop)
        return (..._args: unknown[]) => token
      },
    }
    return new Proxy({}, handler)
  },
}))

vi.mock('@molecule/app-react', async (importOriginal) => ({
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

import { BiasIndicator } from '../BiasIndicator.js'

afterEach(cleanup)

/** The two variants, and the tag each one renders as its root. */
const variants = [
  { compact: false, tag: 'div' },
  { compact: true, tag: 'span' },
] as const

/** The markup the composed content renders as. */
const EXTRA = '<span data-mol-id="bias-extra">extra</span>'

/** What a rendered indicator shows, read right after it rendered. */
interface Rendered {
  /** The root element's markup. */
  markup: string
  /** The root element's classes. */
  classes: string[]
}

/** Renders an indicator and reads its root. */
const renderIndicator = (ui: ReactNode): Rendered => {
  const { container } = render(ui)
  const root = container.querySelector<HTMLElement>('[data-mol-id="bias-indicator"]')
  if (!root) throw new Error('the bias indicator did not render')
  return { markup: root.outerHTML, classes: [...root.classList] }
}

/** The markup of a root with the composed content appended inside its closing tag. */
const withExtra = (markup: string, tag: string): string =>
  markup.replace(new RegExp(`</${tag}>$`), `${EXTRA}</${tag}>`)

describe('BiasIndicator composability', () => {
  it('renders children at the end of the indicator, in both variants', () => {
    for (const { compact, tag } of variants) {
      const plain = renderIndicator(<BiasIndicator bias={0.3} compact={compact} />).markup
      const composed = renderIndicator(
        <BiasIndicator bias={0.3} compact={compact}>
          <span data-mol-id="bias-extra">extra</span>
        </BiasIndicator>,
      ).markup
      // The same indicator, with the child inside the root after everything the
      // indicator rendered: no wrapper element, nothing else moved.
      expect(composed, tag).toBe(withExtra(plain, tag))
    }
  })

  it('merges className onto the root element', () => {
    for (const { compact, tag } of variants) {
      const plain = renderIndicator(<BiasIndicator bias={0.3} compact={compact} />).classes
      const merged = renderIndicator(
        <BiasIndicator bias={0.3} compact={compact} className="parity-cls" />,
      ).classes
      // The component's own classes stay first; the caller's class is appended.
      expect(plain.length, tag).toBeGreaterThan(0)
      expect(plain, tag).not.toContain('parity-cls')
      expect(merged, tag).toEqual([...plain, 'parity-cls'])
    }
  })
})
