// @vitest-environment jsdom
/**
 * Composability of the Svelte `BiasIndicator`: the `children` a consumer composes
 * at the end of the indicator (a snippet, or plain text), and the `className` it
 * merges onto the root. The same tests run against every framework's port
 * (`check-framework-conformance` holds the titles equal).
 *
 * @module
 */

import { createRawSnippet, flushSync, mount, type Snippet, unmount } from 'svelte'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { createSimpleI18nProvider, setProvider } from '@molecule/app-i18n'

import BiasIndicator from '../BiasIndicator.svelte'
import type { BiasIndicatorProps } from '../types.js'

// A ClassMap proxy echoing each accessed member back as its token (e.g. `flex`),
// so tests assert which cm.* class the component applied without a real bond —
// the same stub the React suite installs.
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
        return (..._args: unknown[]): string => token
      },
    }
    return new Proxy({}, handler)
  },
}))

/** A snippet rendering fixed markup, the way a caller fills a slot. */
const raw = (html: string): Snippet => createRawSnippet(() => ({ render: () => html }))

const targets: Array<{ instance: ReturnType<typeof mount>; target: HTMLElement }> = []

beforeEach(() => {
  setProvider(createSimpleI18nProvider('en'))
})

afterEach(() => {
  for (const { instance, target } of targets.splice(0)) {
    void unmount(instance)
    target.remove()
  }
  document.body.innerHTML = ''
})

/** The two variants, and the tag each one renders as its root. */
const variants = [
  { compact: false, tag: 'div' },
  { compact: true, tag: 'span' },
] as const

/** The markup the composed content renders as. */
const EXTRA = '<span data-mol-id="bias-extra">extra</span>'

/** What a mounted indicator shows, read right after it rendered. */
interface Rendered {
  /** The root element's markup, without the comment anchors Svelte anchors blocks with. */
  markup: string
  /** The root element's classes. */
  classes: string[]
}

/** Mounts an indicator and reads its root. */
const mountIndicator = (props: BiasIndicatorProps): Rendered => {
  const target = document.createElement('div')
  document.body.appendChild(target)
  const instance = mount(BiasIndicator, { target, props: { compact: false, ...props } })
  flushSync()
  targets.push({ instance, target })
  const root = target.querySelector<HTMLElement>('[data-mol-id="bias-indicator"]')
  if (!root) throw new Error('the bias indicator did not render')
  return {
    markup: root.outerHTML.replace(/<!--[^>]*-->/g, ''),
    classes: [...root.classList],
  }
}

/** The markup of a root with the composed content appended inside its closing tag. */
const withExtra = (markup: string, tag: string, content: string): string =>
  markup.replace(new RegExp(`</${tag}>$`), `${content}</${tag}>`)

describe('BiasIndicator composability', () => {
  it('renders children at the end of the indicator, in both variants', () => {
    for (const { compact, tag } of variants) {
      const plain = mountIndicator({ bias: 0.3, compact }).markup
      const composed = mountIndicator({ bias: 0.3, compact, children: raw(EXTRA) }).markup
      // The same indicator, with the child inside the root after everything the
      // indicator rendered: no wrapper element, nothing else moved.
      expect(composed, tag).toBe(withExtra(plain, tag, EXTRA))
      // Plain text composes the same way.
      expect(mountIndicator({ bias: 0.3, compact, children: 'extra' }).markup, tag).toBe(
        withExtra(plain, tag, 'extra'),
      )
    }
  })

  it('merges className onto the root element', () => {
    for (const { compact, tag } of variants) {
      const plain = mountIndicator({ bias: 0.3, compact }).classes
      const merged = mountIndicator({ bias: 0.3, compact, className: 'parity-cls' }).classes
      // The component's own classes stay first; the caller's class is appended.
      expect(plain.length, tag).toBeGreaterThan(0)
      expect(plain, tag).not.toContain('parity-cls')
      expect(merged, tag).toEqual([...plain, 'parity-cls'])
    }
  })
})
