// @vitest-environment jsdom
/**
 * Composability of `AmountInput`: `children` rendered below the amount field
 * and `className` merged onto the outer container.
 * Port of `@molecule/app-amount-input-react/src/__tests__/composability.test.tsx`.
 *
 * @module
 */

import '@molecule/app-framework-conformance/ui/setup'
import {
  type ComponentProps,
  createRawSnippet,
  flushSync,
  mount,
  type Snippet,
  unmount,
} from 'svelte'
import { afterEach, describe, expect, it } from 'vitest'

import { createSimpleI18nProvider, setProvider } from '@molecule/app-i18n'

import AmountInput from '../AmountInput.svelte'

const noop = (): void => {}
const EXTRA = '<span data-mol-id="ai-extra">extra</span>'

const raw = (markup: string): Snippet => createRawSnippet(() => ({ render: () => markup }))
const stripComments = (markup: string): string => markup.replace(/<!--[\s\S]*?-->/g, '')

const mounted: ReturnType<typeof mount>[] = []

afterEach(async () => {
  for (const instance of mounted.splice(0)) await unmount(instance)
  document.body.innerHTML = ''
  setProvider(createSimpleI18nProvider('en'))
})

function renderRoot(props: ComponentProps<typeof AmountInput>): HTMLElement {
  const host = document.createElement('div')
  document.body.appendChild(host)
  mounted.push(mount(AmountInput, { target: host, props }))
  flushSync()
  return host.firstElementChild as HTMLElement
}

describe('AmountInput composability', () => {
  it('renders children inside the outer container, below the amount field', () => {
    const plain = stripComments(renderRoot({ amount: 10, onAmountChange: noop }).outerHTML)
    const composed = stripComments(
      renderRoot({ amount: 10, onAmountChange: noop, children: raw(EXTRA) }).outerHTML,
    )
    expect(composed).toBe(plain.replace(/<\/div>$/, `${EXTRA}</div>`))
  })

  it('merges className onto the root element', () => {
    const plain = [...renderRoot({ amount: 10, onAmountChange: noop }).classList]
    const merged = [
      ...renderRoot({ amount: 10, onAmountChange: noop, className: 'parity-cls' }).classList,
    ]
    expect(plain.length).toBeGreaterThan(0)
    expect(plain).not.toContain('parity-cls')
    expect(merged).toEqual([...plain, 'parity-cls'])
  })
})
