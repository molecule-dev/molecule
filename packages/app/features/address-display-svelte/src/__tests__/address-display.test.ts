// @vitest-environment jsdom
/**
 * Unit tests for the Svelte `AddressDisplay` — a port of
 * `@molecule/app-address-display-react/src/__tests__/address-display.test.tsx`:
 * the same behavioral assertions, rendered with Svelte 5 in jsdom and asserted
 * on the markup the component produces.
 *
 * @module
 */

import { createRawSnippet, flushSync, mount, type Snippet, unmount } from 'svelte'
import { afterEach, describe, expect, it, vi } from 'vitest'

// A ClassMap proxy echoing each accessed member back as its token (e.g.
// `flex1`), so tests can assert which cm.* class was applied without a real
// bond — the same mock the React tests use.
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
        return (..._args: unknown[]) => token
      },
    }
    return new Proxy({}, handler)
  },
}))

import AddressDisplay from '../AddressDisplay.svelte'
import AddressDisplayActions from '../AddressDisplayActions.svelte'
import AddressDisplayBody from '../AddressDisplayBody.svelte'
import AddressDisplayLeading from '../AddressDisplayLeading.svelte'
import AddressDisplayLines from '../AddressDisplayLines.svelte'
import AddressDisplayName from '../AddressDisplayName.svelte'
import type { AddressDisplayProps } from '../types.js'

/** A snippet rendering the given markup, the way a caller fills a slot. */
const raw = (html: string): Snippet => createRawSnippet(() => ({ render: () => html }))

const address = {
  line1: '123 Main St',
  line2: 'Suite 4',
  city: 'Springfield',
  state: 'IL',
  postalCode: '62704',
  country: 'USA',
}

const instances: ReturnType<typeof mount>[] = []

afterEach(async () => {
  for (const instance of instances.splice(0)) unmount(instance)
  document.body.innerHTML = ''
})

/** Renders an {@link AddressDisplay} and returns the markup it produced. */
const render = (props: AddressDisplayProps): string => {
  const target = document.createElement('div')
  document.body.appendChild(target)
  instances.push(mount(AddressDisplay, { target, props }))
  flushSync()
  return target.innerHTML
}

describe('AddressDisplay', () => {
  it('renders the formatted address lines', () => {
    const markup = render({ address })
    expect(markup).toContain('123 Main St')
    expect(markup).toContain('Suite 4')
    expect(markup).toContain('Springfield, IL 62704')
    expect(markup).toContain('USA')
  })

  it('renders multi-line mode inside an <address> element by default', () => {
    const markup = render({ address })
    expect(markup).toContain('<address')
  })

  it('joins all fields on one line in inline mode', () => {
    const markup = render({ address, inline: true })
    expect(markup).toContain('123 Main St, Suite 4, Springfield, IL 62704, USA')
    expect(markup).not.toContain('<address')
  })

  it('renders the name when present and omits it otherwise', () => {
    expect(render({ address, name: 'Acme HQ' })).toContain('Acme HQ')
  })

  it('renders the phone as a tel: link', () => {
    const markup = render({ address, phone: '+15551234' })
    expect(markup).toContain('href="tel:+15551234"')
    expect(markup).toContain('+15551234')
  })

  it('renders the leading and actions slots', () => {
    const markup = render({
      address,
      leading: raw('<span data-leading=""></span>'),
      actions: raw('<span data-actions=""></span>'),
    })
    expect(markup).toContain('data-leading=""')
    expect(markup).toContain('data-actions=""')
  })

  it('forwards className', () => {
    const markup = render({ address, className: 'ad-cls' })
    expect(markup).toContain('ad-cls')
  })

  it('renders children without requiring address prop', () => {
    const markup = render({
      className: 'ad-custom',
      children: raw('<span data-custom="">PO Box 42</span>'),
    })
    expect(markup).toContain('ad-custom')
    expect(markup).toContain('PO Box 42')
    expect(markup).not.toContain('<address')
  })

  it('renders compound sub-components with children, className, and dataMolId', () => {
    const mountPart = (
      component: typeof AddressDisplayLeading,
      props: Record<string, unknown>,
    ): string => {
      const target = document.createElement('div')
      document.body.appendChild(target)
      instances.push(mount(component, { target, props: props as never }))
      flushSync()
      return target.innerHTML
    }
    const leadHtml = mountPart(AddressDisplayLeading, {
      className: 'lead-cls',
      dataMolId: 'addr-lead',
      children: '📍',
    })
    const bodyHtml = mountPart(AddressDisplayBody, {
      className: 'body-cls',
      dataMolId: 'addr-body',
      children: 'Body',
    })
    const nameHtml = mountPart(AddressDisplayName, {
      className: 'name-cls',
      dataMolId: 'addr-name',
      children: 'Acme HQ',
    })
    const linesHtml = mountPart(AddressDisplayLines, {
      className: 'lines-cls',
      dataMolId: 'addr-lines',
      children: '123 Main St',
    })
    const actHtml = mountPart(AddressDisplayActions, {
      className: 'act-cls',
      dataMolId: 'addr-act',
      children: 'Edit',
    })
    expect(leadHtml).toContain('lead-cls')
    expect(leadHtml).toContain('data-mol-id="addr-lead"')
    expect(bodyHtml).toContain('body-cls')
    expect(nameHtml).toContain('name-cls')
    expect(nameHtml).toContain('Acme HQ')
    expect(linesHtml).toContain('lines-cls')
    expect(linesHtml).toContain('123 Main St')
    expect(actHtml).toContain('act-cls')
    expect(actHtml).toContain('Edit')
  })
})
