// @vitest-environment jsdom
/**
 * Composability of the Vue `BiasIndicator`: the `children` a consumer composes
 * at the end of the indicator (the default slot, or a `children` prop), and the
 * `className` it merges onto the root. The same tests run against every
 * framework's port (`check-framework-conformance` holds the titles equal).
 *
 * @module
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, defineComponent, h, type VNodeChild } from 'vue'

import { createSimpleI18nProvider, setProvider } from '@molecule/app-i18n'

import { BiasIndicator } from '../BiasIndicator.js'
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

const apps: Array<{ app: ReturnType<typeof createApp>; host: HTMLElement }> = []

beforeEach(() => {
  setProvider(createSimpleI18nProvider('en'))
})

afterEach(() => {
  for (const { app, host } of apps.splice(0)) {
    app.unmount()
    host.remove()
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
  /** The root element's markup, without the comment anchors Vue anchors nodes with. */
  markup: string
  /** The root element's classes. */
  classes: string[]
}

/** Mounts an indicator and reads its root. */
const mountIndicator = (props: BiasIndicatorProps, children?: VNodeChild[]): Rendered => {
  const host = document.createElement('div')
  document.body.appendChild(host)
  // `compact` has a runtime default, so the component's resolved props require it.
  const app = createApp(
    defineComponent({
      render: (): VNodeChild => h(BiasIndicator, { compact: false, ...props }, children),
    }),
  )
  app.mount(host)
  apps.push({ app, host })
  const root = host.firstElementChild as HTMLElement | null
  if (!root) throw new Error('the bias indicator did not render')
  return {
    markup: root.outerHTML.replace(/<!--[^>]*-->/g, ''),
    classes: [...root.classList],
  }
}

/** The markup of a root with the composed content appended inside its closing tag. */
const withExtra = (markup: string, tag: string): string =>
  markup.replace(new RegExp(`</${tag}>$`), `${EXTRA}</${tag}>`)

describe('BiasIndicator composability', () => {
  it('renders children at the end of the indicator, in both variants', () => {
    for (const { compact, tag } of variants) {
      const plain = mountIndicator({ bias: 0.3, compact }).markup
      const composed = mountIndicator({ bias: 0.3, compact }, [
        h('span', { 'data-mol-id': 'bias-extra' }, 'extra'),
      ]).markup
      // The `children` prop carries the same content.
      const fromProp = mountIndicator({
        bias: 0.3,
        compact,
        children: h('span', { 'data-mol-id': 'bias-extra' }, 'extra'),
      }).markup
      // The same indicator, with the child inside the root after everything the
      // indicator rendered: no wrapper element, nothing else moved.
      for (const markup of [composed, fromProp]) {
        expect(markup, tag).toBe(withExtra(plain, tag))
      }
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
