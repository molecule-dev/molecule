// @vitest-environment jsdom
/**
 * Composability of `AdjustmentSlider`: `children` rendered below the slider and
 * `className` merged onto the outer container. The same tests run against every
 * framework's port (`check-framework-conformance` holds the titles equal).
 *
 * @module
 */

import { cleanup, render } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { createSimpleI18nProvider } from '@molecule/app-i18n'
import { I18nProvider } from '@molecule/app-react'
import { setClassMap, type UIClassMap } from '@molecule/app-ui'

import { AdjustmentSlider } from '../AdjustmentSlider.js'

function buildStubClassMap(): UIClassMap {
  const handler: ProxyHandler<Record<string, unknown>> = {
    get(_target, prop): unknown {
      if (prop === 'cn') {
        return (...classes: unknown[]) =>
          classes.filter((c) => typeof c === 'string' && c.length > 0).join(' ')
      }
      if (prop === 'sp') return () => ({})
      const token = String(prop)
      const fn = (..._args: unknown[]): string => token
      return new Proxy(fn, {
        get(_t, key) {
          if (key === Symbol.toPrimitive || key === 'toString') return () => token
          return undefined
        },
      })
    },
  }
  return new Proxy({}, handler) as unknown as UIClassMap
}

const EXTRA = '<span data-mol-id="as-extra">extra</span>'

beforeEach(() => {
  setClassMap(buildStubClassMap())
})

afterEach(() => {
  cleanup()
})

describe('AdjustmentSlider composability', () => {
  it('renders children inside the outer container, below the slider', () => {
    const { container: plainHost, unmount: unmountPlain } = render(
      <I18nProvider provider={createSimpleI18nProvider('en')}>
        <AdjustmentSlider label="Brightness" value={25} onChange={() => {}} />
      </I18nProvider>,
    )
    const plain = (plainHost.firstElementChild as HTMLElement).outerHTML
    unmountPlain()

    const { container: composedHost } = render(
      <I18nProvider provider={createSimpleI18nProvider('en')}>
        <AdjustmentSlider label="Brightness" value={25} onChange={() => {}}>
          <span data-mol-id="as-extra">extra</span>
        </AdjustmentSlider>
      </I18nProvider>,
    )
    const composed = (composedHost.firstElementChild as HTMLElement).outerHTML

    expect(composed).toBe(plain.replace(/<\/div>$/, `${EXTRA}</div>`))
  })

  it('merges className onto the root element', () => {
    const { container: plainHost, unmount: unmountPlain } = render(
      <I18nProvider provider={createSimpleI18nProvider('en')}>
        <AdjustmentSlider label="Brightness" value={25} onChange={() => {}} />
      </I18nProvider>,
    )
    const plain = [...(plainHost.firstElementChild as HTMLElement).classList]
    unmountPlain()

    const { container: mergedHost } = render(
      <I18nProvider provider={createSimpleI18nProvider('en')}>
        <AdjustmentSlider
          label="Brightness"
          value={25}
          onChange={() => {}}
          className="parity-cls"
        />
      </I18nProvider>,
    )
    const merged = [...(mergedHost.firstElementChild as HTMLElement).classList]

    expect(plain.length).toBeGreaterThan(0)
    expect(plain).not.toContain('parity-cls')
    expect(merged).toEqual([...plain, 'parity-cls'])
  })
})
