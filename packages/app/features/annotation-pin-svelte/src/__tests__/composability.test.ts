// @vitest-environment jsdom
/**
 * Composability of `AnnotationPin`: `children` rendered after the marker button
 * and before the popup, and `className` merged onto the root wrapper.
 * Port of `@molecule/app-annotation-pin-react/src/__tests__/composability.test.tsx`.
 *
 * @module
 */

import { createRawSnippet, flushSync, mount, type Snippet, unmount } from 'svelte'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@molecule/app-ui', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getClassMap: () => {
    const handler: ProxyHandler<Record<string, unknown>> = {
      get(_t, prop) {
        if (prop === 'cn') {
          return (...cls: unknown[]) =>
            cls
              .flat(Infinity)
              .map((c) => (typeof c === 'function' ? c() : c))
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

import { createSimpleI18nProvider, setProvider } from '@molecule/app-i18n'

import { AnnotationPin } from '../components.js'
import type { AnnotationPinProps } from '../types.js'

const EXTRA = '<span data-mol-id="ap-extra">extra</span>'

const raw = (markup: string): Snippet => createRawSnippet(() => ({ render: () => markup }))
const stripComments = (markup: string): string => markup.replace(/<!--[\s\S]*?-->/g, '')
const elementTags = (root: Element): string[] => Array.from(root.children).map((el) => el.tagName)

const mounted: Array<ReturnType<typeof mount>> = []

beforeEach(() => {
  setProvider(createSimpleI18nProvider('en'))
})

afterEach(async () => {
  for (const instance of mounted.splice(0)) await unmount(instance)
  document.body.innerHTML = ''
})

function renderRoot(props: AnnotationPinProps): HTMLElement {
  const host = document.createElement('div')
  document.body.appendChild(host)
  mounted.push(mount(AnnotationPin, { target: host, props }))
  flushSync()
  return host.firstElementChild as HTMLElement
}

describe('AnnotationPin composability', () => {
  it('renders children inside the pin wrapper, after the marker and before the popup', () => {
    const plain = stripComments(renderRoot({ position: { x: 0.5, y: 0.5 }, label: 1 }).outerHTML)
    const composed = stripComments(
      renderRoot({ position: { x: 0.5, y: 0.5 }, label: 1, children: raw(EXTRA) }).outerHTML,
    )
    expect(composed).toBe(plain.replace(/<\/div>$/, `${EXTRA}</div>`))
  })

  it('keeps children between the marker and the popup while selected', () => {
    const root = renderRoot({
      position: { x: 0.5, y: 0.5 },
      label: 1,
      note: 'Note',
      selected: true,
      children: raw(EXTRA),
    })
    expect(elementTags(root)).toEqual(['BUTTON', 'SPAN', 'DIV'])
    expect(root.querySelector('[data-mol-id="ap-extra"]')?.textContent).toBe('extra')
  })

  it('merges className onto the root element', () => {
    const plain = [...renderRoot({ position: { x: 0.5, y: 0.5 }, label: 1 }).classList]
    const merged = [
      ...renderRoot({ position: { x: 0.5, y: 0.5 }, label: 1, className: 'parity-cls' }).classList,
    ]
    expect(plain).not.toContain('parity-cls')
    expect(merged).toEqual([...plain, 'parity-cls'])
  })
})
