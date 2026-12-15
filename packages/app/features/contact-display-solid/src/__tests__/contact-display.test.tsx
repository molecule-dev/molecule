// @vitest-environment jsdom
/**
 * Unit tests for the Solid `ContactDisplay` — a port of
 * `@molecule/app-contact-display-react/src/__tests__/contact-display.test.tsx`:
 * the same behavioral assertions, rendered with Solid in jsdom and asserted on
 * the markup the component produces.
 *
 * @module
 */

import { afterEach, describe, expect, it, vi } from 'vitest'

// A ClassMap proxy giving each accessed member a `cm-` token (e.g.
// `cm-flex`, `cm-position`), so tests can assert which cm.* class was applied
// without a real bond — the same mock the React tests use. `flex` names its
// direction argument (`cm-flex-col` / `cm-flex-row`) so the tests can
// distinguish the card (column) layout from the row/compact (row) layouts.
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
        if (prop === 'flex') {
          return (opts?: { direction?: string }) =>
            opts?.direction ? `cm-flex-${opts.direction}` : 'cm-flex'
        }
        const token = `cm-${String(prop)}`
        return (..._args: unknown[]) => token
      },
    }
    return new Proxy({}, handler)
  },
}))

vi.mock('@molecule/app-ui-solid', async (importOriginal) => {
  return {
    ...(await importOriginal<Record<string, unknown>>()),
    // The same stub the React tests install for `@molecule/app-ui-react`:
    // an `<img data-avatar data-avatar-name>`.
    Avatar: (props: { src?: string; name?: string }) => {
      const img = document.createElement('img')
      img.setAttribute('data-avatar', props.src ?? '')
      img.setAttribute('data-avatar-name', props.name ?? '')
      return img
    },
  }
})

import { render } from 'solid-js/web'

import type { ContactDisplayProps } from '../types.js'

const { ContactDisplay } = await import('../ContactDisplay.jsx')

const disposers: Array<() => void> = []

afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose()
})

/** Renders a `ContactDisplay` with Solid's browser renderer and returns its container. */
function mount(props: ContactDisplayProps): HTMLElement {
  const container = document.createElement('div')
  document.body.appendChild(container)
  disposers.push(render(() => ContactDisplay(props), container))
  return container
}

/** Renders a `ContactDisplay` with Solid's browser renderer and returns the markup. */
function html(props: ContactDisplayProps): string {
  return mount(props).innerHTML
}

/** The row's transparent open button. */
const openButton = (container: HTMLElement): HTMLButtonElement =>
  container.querySelector('[data-mol-id="contact-display-open"]')!

const contact = {
  name: 'Jane Doe',
  email: 'jane@example.com',
  phone: '+15551234',
  role: 'CTO',
  company: 'Acme Inc.',
  address: '123 Main St',
}

describe('ContactDisplay', () => {
  it('renders the name and role', () => {
    const markup = html({ contact })
    expect(markup).toContain('Jane Doe')
    expect(markup).toContain('CTO')
  })

  it('renders the avatar carrying the contact name', () => {
    const markup = html({ contact })
    expect(markup).toContain('data-avatar-name="Jane Doe"')
  })

  it('renders email and phone as mailto/tel links in the card layout', () => {
    const markup = html({ contact })
    expect(markup).toContain('href="mailto:jane@example.com"')
    expect(markup).toContain('href="tel:+15551234"')
    expect(markup).toContain('123 Main St')
  })

  it('hides email/phone/address in the compact layout', () => {
    const markup = html({ contact, layout: 'compact' })
    expect(markup).not.toContain('mailto:')
    expect(markup).not.toContain('tel:')
    expect(markup).toContain('Jane Doe')
  })

  it('renders the company', () => {
    const markup = html({ contact })
    expect(markup).toContain('Acme Inc.')
  })

  it('marks the row clickable only when onClick is supplied', () => {
    const clickable = html({ contact, onClick: () => {} })
    expect(clickable).toContain('cm-position')
    const plain = html({ contact })
    expect(plain).not.toContain('cm-position')
  })

  it('lays the card layout out as a column and row/compact as a row', () => {
    // Regression: the outer flex direction used to be `col ? 'row' : 'row'`
    // (both branches 'row'), so the card layout never became a column.
    const card = html({ contact, layout: 'card' })
    expect(card).toContain('cm-flex-col')
    expect(card).not.toContain('cm-flex-row')

    const row = html({ contact, layout: 'row' })
    expect(row).toContain('cm-flex-row')
    expect(row).not.toContain('cm-flex-col')

    const compact = html({ contact, layout: 'compact' })
    expect(compact).toContain('cm-flex-row')
    expect(compact).not.toContain('cm-flex-col')
  })

  it('renders the actions slot and forwards className', () => {
    const markup = html({
      contact,
      actions: (() => {
        const button = document.createElement('button')
        button.setAttribute('data-actions', '')
        return button
      })(),
      className: 'cd-cls',
    })
    expect(markup).toContain('data-actions=""')
    expect(markup).toContain('cd-cls')
  })

  it('renders the open button only when onClick is supplied', () => {
    const clickable = html({ contact, onClick: () => {} })
    expect(clickable).toContain('<button type="button"')
    const plain = html({ contact })
    expect(plain).not.toContain('<button')
  })

  it('clicking the open button calls onClick', () => {
    const onClick = vi.fn()
    const container = mount({ contact, onClick })
    openButton(container).click()
    expect(onClick).toHaveBeenCalledTimes(1)
  })

  it('clicking an inner control does not call onClick', () => {
    const onClick = vi.fn()
    const container = mount({
      contact,
      onClick,
      actions: (() => {
        const button = document.createElement('button')
        button.setAttribute('data-actions', '')
        return button
      })(),
    })
    container
      .querySelector('[data-actions]')!
      .dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
    expect(onClick).not.toHaveBeenCalled()
  })

  it('the open button is named by the label', () => {
    const container = mount({ contact, onClick: () => {} })
    const namedBy = openButton(container).getAttribute('aria-labelledby')!
    expect(document.getElementById(namedBy)?.textContent).toBe('Jane Doe')
  })

  it('without onClick there is no open button', () => {
    const container = mount({ contact })
    expect(container.querySelector('button')).toBeNull()
    expect(container.querySelector('[data-mol-id="contact-display-open"]')).toBeNull()
  })

  it('renders children and merges className', () => {
    const container = document.createElement('div')
    document.body.appendChild(container)
    disposers.push(
      render(
        () => (
          <ContactDisplay contact={contact} className="custom-contact">
            <span data-extra="">VIP Contact</span>
          </ContactDisplay>
        ),
        container,
      ),
    )
    expect(container.innerHTML).toContain('custom-contact')
    expect(container.innerHTML).toContain('VIP Contact')
  })
})
