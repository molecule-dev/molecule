// @vitest-environment jsdom
/**
 * Composability of `AmountInput`: `children` rendered below the amount field
 * and `className` merged onto the outer container.
 * Port of `@molecule/app-amount-input-react/src/__tests__/composability.test.tsx`.
 *
 * @module
 */

import '@molecule/app-framework-conformance/ui/setup'
import type { JSX } from 'solid-js'
import { render } from 'solid-js/web'
import { afterEach, describe, expect, it } from 'vitest'

import { createSimpleI18nProvider, setProvider } from '@molecule/app-i18n'

import { AmountInput } from '../AmountInput.jsx'

const noop = (): void => {}
const EXTRA = '<span data-mol-id="ai-extra">extra</span>'

const disposers: Array<() => void> = []

afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose()
  document.body.innerHTML = ''
  setProvider(createSimpleI18nProvider('en'))
})

function renderRoot(view: () => JSX.Element): HTMLElement {
  const host = document.createElement('div')
  document.body.appendChild(host)
  disposers.push(render(view, host))
  return host.firstElementChild as HTMLElement
}

describe('AmountInput composability', () => {
  it('renders children inside the outer container, below the amount field', () => {
    const plain = renderRoot(() => <AmountInput amount={10} onAmountChange={noop} />).outerHTML
    const composed = renderRoot(() => (
      <AmountInput amount={10} onAmountChange={noop}>
        <span data-mol-id="ai-extra">extra</span>
      </AmountInput>
    )).outerHTML
    expect(composed).toBe(plain.replace(/<\/div>$/, `${EXTRA}</div>`))
  })

  it('merges className onto the root element', () => {
    const plain = [...renderRoot(() => <AmountInput amount={10} onAmountChange={noop} />).classList]
    const merged = [
      ...renderRoot(() => <AmountInput amount={10} onAmountChange={noop} className="parity-cls" />)
        .classList,
    ]
    expect(plain.length).toBeGreaterThan(0)
    expect(plain).not.toContain('parity-cls')
    expect(merged).toEqual([...plain, 'parity-cls'])
  })
})
