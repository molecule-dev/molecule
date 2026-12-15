// @vitest-environment jsdom

/**
 * Composability of `<AuthorBioCard>`: the `children` a consumer composes under
 * the author row, and the `className` it merges onto the root. The same tests
 * run against every framework's port (`check-framework-conformance` holds the
 * titles equal).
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

// The card is the component's root: the marker makes it findable, and its
// class is exactly what the card passed it.
vi.mock('@molecule/app-ui-react', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  Avatar: () => null,
  Button: () => null,
  Card: ({
    children,
    className,
  }: {
    children?: ReactNode
    className?: string
    'data-mol-id'?: string
  }) => (
    <div data-testid="card" className={className}>
      {children}
    </div>
  ),
}))

import { AuthorBioCard } from '../AuthorBioCard.js'

afterEach(cleanup)

const baseAuthor = {
  id: 'alice',
  name: 'Alice Example',
  bio: 'Writes about distributed systems.',
}

const layouts = ['compact', 'full'] as const

/** The markup the composed content renders as. */
const EXTRA = '<span data-mol-id="card-extra">extra</span>'

/** What a rendered card shows, read right after it rendered. */
interface Rendered {
  /** The root element's markup. */
  markup: string
  /** The root element's classes. */
  classes: string[]
}

/** Renders a card and reads its root. */
const renderCard = (ui: ReactNode): Rendered => {
  const { container } = render(ui)
  const root = container.querySelector<HTMLElement>('[data-testid="card"]')
  if (!root) throw new Error('the author bio card did not render')
  return { markup: root.outerHTML, classes: [...root.classList] }
}

describe('AuthorBioCard composability', () => {
  it('renders children under the author row, inside the card, in both layouts', () => {
    for (const layout of layouts) {
      const plain = renderCard(<AuthorBioCard author={baseAuthor} layout={layout} />).markup
      const composed = renderCard(
        <AuthorBioCard author={baseAuthor} layout={layout}>
          <span data-mol-id="card-extra">extra</span>
        </AuthorBioCard>,
      ).markup
      // The same card, with the child inside the root under everything the
      // card rendered: no wrapper element, nothing else moved.
      expect(composed, layout).toBe(plain.replace(/<\/div>$/, `${EXTRA}</div>`))
    }
  })

  it('merges className onto the root element', () => {
    for (const layout of layouts) {
      const plain = renderCard(<AuthorBioCard author={baseAuthor} layout={layout} />).classes
      const merged = renderCard(
        <AuthorBioCard author={baseAuthor} layout={layout} className="parity-cls" />,
      ).classes
      // The root's own classes stay first; the caller's class is appended.
      expect(plain, layout).not.toContain('parity-cls')
      expect(merged.slice(0, -1), layout).toEqual(plain)
      expect(merged.at(-1), layout).toBe('parity-cls')
    }
  })
})
