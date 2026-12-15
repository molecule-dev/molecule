// @vitest-environment jsdom
/**
 * Unit tests for the Svelte `ContactForm` — a port of
 * `@molecule/app-contact-form-react`'s own suite: the same behavioral
 * assertions, rendered with a real Svelte mount (jsdom) and asserted on the
 * markup the component produces.
 *
 * @module
 */

import { createRawSnippet, mount, unmount } from 'svelte'
import { afterEach, describe, expect, it, vi } from 'vitest'

// Proxy ClassMap echoing each accessed member back as its token (e.g. `stack`),
// so tests can assert which cm.* class was applied without a real bond — the
// same mock the React suite uses.
// The kit's Input, Select and Textarea read `fieldLayout` from this module, so the actual module
// stays and only the ClassMap is replaced.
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

// The React suite's translation mock: each key falls back to its default value.
vi.mock('@molecule/app-svelte', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useTranslation: () => ({
    t: (_key: string, _values: unknown, opts?: { defaultValue?: string }) =>
      opts?.defaultValue ?? _key,
  }),
}))

// The real `@molecule/app-ui-svelte` Input/Textarea/Button render against the
// mocked ClassMap and translations above — the same observable markup the React
// suite's UI mocks produce (`aria-label`, placeholder, button text).

import ContactForm from '../ContactForm.svelte'
import ContactFormDescription from '../ContactFormDescription.svelte'
import ContactFormError from '../ContactFormError.svelte'
import ContactFormHeader from '../ContactFormHeader.svelte'
import ContactFormSuccess from '../ContactFormSuccess.svelte'
import ContactFormTitle from '../ContactFormTitle.svelte'
import type { ContactFormProps } from '../types.js'

interface Mounted {
  /**
   * The handle `unmount` takes back. Svelte's wildcard `*.svelte` module
   * declaration types a component as `LegacyComponentType`, so `mount()`
   * resolves its export object to the legacy instance shape
   * (`{ $on?, $set? } & Record<string, any>`), not `Record<string, never>`.
   */
  component: ReturnType<typeof mount<ContactFormProps, Record<string, unknown>>>
  target: HTMLElement
}

const mounted: Mounted[] = []

afterEach(() => {
  for (const { component, target } of mounted.splice(0)) {
    void unmount(component)
    target.remove()
  }
})

/**
 * Mounts `ContactForm` with the given props.
 *
 * @param props - The component props; `onSubmit` defaults to a noop when omitted.
 * @returns The mounted instance and its target element.
 */
function render(props: Partial<ContactFormProps> = {}): Mounted {
  const target = document.createElement('div')
  document.body.appendChild(target)
  const fullProps: ContactFormProps = { ...props, onSubmit: props.onSubmit ?? (() => {}) }
  const component = mount(ContactForm, { target, props: fullProps })
  const entry = { component, target }
  mounted.push(entry)
  return entry
}

describe('ContactForm', () => {
  it('renders the name, email, and message fields', () => {
    const markup = render().target.innerHTML
    expect(markup).toContain('aria-label="Name"')
    expect(markup).toContain('aria-label="Email"')
    expect(markup).toContain('aria-label="Message"')
  })

  it('renders the title and description when present and omits the header otherwise', () => {
    const withHeader = render({ title: 'Contact us', description: 'we reply fast' }).target
      .innerHTML
    expect(withHeader).toContain('Contact us')
    expect(withHeader).toContain('we reply fast')
    expect(render().target.innerHTML).not.toContain('<header')
  })

  it('renders the default submit label', () => {
    expect(render().target.innerHTML).toContain('Send message')
  })

  it('honours a custom submitLabel', () => {
    const markup = render({ submitLabel: 'Get in touch' }).target.innerHTML
    expect(markup).toContain('Get in touch')
    expect(markup).not.toContain('Send message')
  })

  it('renders the extraFields slot', () => {
    const extraFields = createRawSnippet(() => ({ render: () => '<input data-extra="" />' }))
    const markup = render({ extraFields }).target.innerHTML
    expect(markup).toContain('data-extra=""')
  })

  it('forwards className onto the form', () => {
    expect(render({ className: 'cf-cls' }).target.innerHTML).toContain('cf-cls')
  })

  it('renders children inside the form', () => {
    const children = createRawSnippet(() => ({ render: () => '<input data-child-field="" />' }))
    const markup = render({ className: 'cf-with-children', children }).target.innerHTML
    expect(markup).toContain('cf-with-children')
    expect(markup).toContain('data-child-field=""')
  })

  it('renders compound sub-components ContactFormHeader, ContactFormTitle, ContactFormDescription, ContactFormError, and ContactFormSuccess', () => {
    const mountPart = (comp: never, props: Record<string, unknown>): string => {
      const target = document.createElement('div')
      document.body.appendChild(target)
      const instance = mount(comp, { target, props })
      const out = target.innerHTML
      void unmount(instance)
      target.remove()
      return out
    }
    expect(
      mountPart(ContactFormHeader as never, {
        className: 'hdr-cls',
        dataMolId: 'hdr-id',
        children: 'Hdr',
      }),
    ).toContain('data-mol-id="hdr-id"')
    expect(
      mountPart(ContactFormTitle as never, {
        className: 'ttl-cls',
        dataMolId: 'ttl-id',
        children: 'Contact',
      }),
    ).toContain('Contact')
    expect(
      mountPart(ContactFormDescription as never, {
        className: 'desc-cls',
        dataMolId: 'desc-id',
        children: 'Fast reply',
      }),
    ).toContain('Fast reply')
    const errOut = mountPart(ContactFormError as never, {
      className: 'err-cls',
      dataMolId: 'err-id',
      children: 'Failed',
    })
    expect(errOut).toContain('role="alert"')
    expect(errOut).toContain('Failed')
    const okOut = mountPart(ContactFormSuccess as never, {
      className: 'ok-cls',
      dataMolId: 'ok-id',
      children: 'Sent',
    })
    expect(okOut).toContain('ok-cls')
    expect(okOut).toContain('Sent')
  })
})
