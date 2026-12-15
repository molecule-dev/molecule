// @vitest-environment jsdom
/**
 * Composability of `AnnotationPin`: `children` rendered after the marker button
 * and before the popup, and `className` merged onto the root wrapper. The same
 * tests run against every framework's port (`check-framework-conformance` holds
 * the titles equal).
 *
 * @module
 */

import { cleanup, render } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { createSimpleI18nProvider } from '@molecule/app-i18n'
import { I18nProvider } from '@molecule/app-react'
import { setClassMap, type UIClassMap } from '@molecule/app-ui'

import { AnnotationPin } from '../AnnotationPin.js'

function buildStubClassMap(): UIClassMap {
  const handler: ProxyHandler<Record<string, unknown>> = {
    get(_target, prop): unknown {
      if (prop === 'cn') {
        return (...classes: unknown[]) =>
          classes.filter((c) => typeof c === 'string' && c.length > 0).join(' ')
      }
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

const EXTRA = '<span data-mol-id="ap-extra">extra</span>'

const elementTags = (root: Element): string[] => Array.from(root.children).map((el) => el.tagName)

beforeEach(() => {
  setClassMap(buildStubClassMap())
})

afterEach(() => {
  cleanup()
})

describe('AnnotationPin composability', () => {
  it('renders children inside the pin wrapper, after the marker and before the popup', () => {
    const { container: plainHost, unmount: unmountPlain } = render(
      <I18nProvider provider={createSimpleI18nProvider('en')}>
        <AnnotationPin position={{ x: 0.5, y: 0.5 }} label={1} />
      </I18nProvider>,
    )
    const plain = (plainHost.firstElementChild as HTMLElement).outerHTML
    unmountPlain()

    const { container: composedHost } = render(
      <I18nProvider provider={createSimpleI18nProvider('en')}>
        <AnnotationPin position={{ x: 0.5, y: 0.5 }} label={1}>
          <span data-mol-id="ap-extra">extra</span>
        </AnnotationPin>
      </I18nProvider>,
    )
    const composed = (composedHost.firstElementChild as HTMLElement).outerHTML

    expect(composed).toBe(plain.replace(/<\/div>$/, `${EXTRA}</div>`))
  })

  it('keeps children between the marker and the popup while selected', () => {
    const { container } = render(
      <I18nProvider provider={createSimpleI18nProvider('en')}>
        <AnnotationPin position={{ x: 0.5, y: 0.5 }} label={1} note="Note" selected>
          <span data-mol-id="ap-extra">extra</span>
        </AnnotationPin>
      </I18nProvider>,
    )
    const root = container.firstElementChild as HTMLElement
    expect(elementTags(root)).toEqual(['BUTTON', 'SPAN', 'DIV'])
    expect(root.querySelector('[data-mol-id="ap-extra"]')?.textContent).toBe('extra')
  })

  it('merges className onto the root element', () => {
    const { container: plainHost, unmount: unmountPlain } = render(
      <I18nProvider provider={createSimpleI18nProvider('en')}>
        <AnnotationPin position={{ x: 0.5, y: 0.5 }} label={1} />
      </I18nProvider>,
    )
    const plain = [...(plainHost.firstElementChild as HTMLElement).classList]
    unmountPlain()

    const { container: mergedHost } = render(
      <I18nProvider provider={createSimpleI18nProvider('en')}>
        <AnnotationPin position={{ x: 0.5, y: 0.5 }} label={1} className="parity-cls" />
      </I18nProvider>,
    )
    const merged = [...(mergedHost.firstElementChild as HTMLElement).classList]

    expect(plain).not.toContain('parity-cls')
    expect(merged).toEqual([...plain, 'parity-cls'])
  })
})
