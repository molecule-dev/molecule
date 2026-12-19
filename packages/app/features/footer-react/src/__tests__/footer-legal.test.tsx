// @vitest-environment jsdom
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import type { ReactNode, Ref } from 'react'
import { createElement } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { createRichTranslator, type TranslateFunction } from '@molecule/app-i18n'

// A mutable i18n catalog the tests can seed to simulate an app that registered
// real legal HTML. Hoisted so the `vi.mock` factory below can reference it.
const { catalog } = vi.hoisted(() => ({ catalog: {} as Record<string, string> }))

// Proxy ClassMap echoing each accessed member back as its token (e.g. `prose`),
// so tests can assert which cm.* class was applied without a real bond.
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

// `t()` consults the seeded catalog first, then the inline defaultValue — the
// same resolution order the real i18n provider uses (bond value → fallback).
vi.mock('@molecule/app-react', async (importOriginal) => {
  const t: TranslateFunction = (key, values, opts) => {
    let out = catalog[key] ?? opts?.defaultValue ?? key
    if (values)
      for (const [k, v] of Object.entries(values)) out = out.replaceAll(`{{${k}}}`, String(v))
    return out
  }
  return {
    ...(await importOriginal<Record<string, unknown>>()),
    useTranslation: () => ({
      t,
      locale: 'en',
      setLocale: () => {},
      locales: [
        { code: 'en', name: 'English' },
        { code: 'es', name: 'Español' },
      ],
    }),
    useRichTranslation: () => createRichTranslator(t),
    useVersion: () => ({ state: { version: '2.0.0' } }),
  }
})

vi.mock('@molecule/app-ui-react', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  Icon: ({ name }: { name?: string }) => createElement('span', { 'data-icon': name }),
  // Render children only when open, like the real Modal — so a closed modal has
  // no body and an opened one exposes exactly what the footer put inside it.
  Modal: ({
    open,
    children,
    ref,
  }: {
    open: boolean
    children?: ReactNode
    ref?: Ref<HTMLDivElement>
  }) => (open ? createElement('div', { 'data-modal': '', ref }, children) : null),
}))

vi.mock('@molecule/app-react/link', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  Link: ({ to, children }: { to: string; children?: ReactNode }) =>
    createElement('a', { href: to, 'data-link': '' }, children),
}))

const { AppFooter, LegalModal } = await import('../AppFooter.js')

afterEach(() => {
  cleanup()
  for (const k of Object.keys(catalog)) delete catalog[k]
})

/** Open the Privacy or Terms modal and return the rendered modal element. */
function openLegalModal(label: 'Privacy Policy' | 'Terms of Service'): HTMLElement {
  const { container, getByRole } = render(
    createElement(AppFooter, { appName: 'Acme', aboutHref: '/about' }),
  )
  fireEvent.click(getByRole('button', { name: label }))
  const modal = container.querySelector<HTMLElement>('[data-modal]')
  if (!modal) throw new Error(`${label} modal did not open`)
  return modal
}

describe('AppFooter legal modals — no silently-blank modal (empty content)', () => {
  it('shows the honest placeholder in the Privacy modal when content is empty', () => {
    const modal = openLegalModal('Privacy Policy')
    // The modal is not blank — it carries the configured-placeholder message.
    expect(modal.textContent).toContain('This content has not been configured yet')
    expect(modal.textContent).toContain('app owner must provide it')
    expect((modal.textContent ?? '').trim().length).toBeGreaterThan(0)
    // Placeholder branch renders the message as plain text in a <p> — NOT an
    // injected-HTML <div> (which would be blank when content is empty).
    expect(modal.firstElementChild?.tagName).toBe('P')
  })

  it('shows the honest placeholder in the Terms modal when content is empty', () => {
    const modal = openLegalModal('Terms of Service')
    expect(modal.textContent).toContain('This content has not been configured yet')
    expect(modal.firstElementChild?.tagName).toBe('P')
  })
})

describe('AppFooter legal modals — {{appName}} renders as text', () => {
  it('a markup-carrying appName renders inert, not as script/img tags', () => {
    catalog['content.privacyPolicy'] = '<p>Privacy Policy for {{appName}}.</p>'
    const { container, getByRole } = render(
      createElement(AppFooter, {
        appName: 'Acme<img src=x onerror=alert(1)><script>evil()</script>',
        aboutHref: '/about',
      }),
    )
    fireEvent.click(getByRole('button', { name: 'Privacy Policy' }))
    const modal = container.querySelector<HTMLElement>('[data-modal]')!
    const html = modal.firstElementChild!.innerHTML
    expect(html).toContain('&lt;script&gt;')
    expect(html).toContain('&lt;img')
    // No live script/img element was created from the appName.
    expect(modal.querySelector('script')).toBeNull()
    expect(modal.querySelector('img')).toBeNull()
  })
})

describe('AppFooter legal modals — app-registered content renders as HTML', () => {
  it('renders registered privacy HTML instead of the placeholder', () => {
    catalog['content.privacyPolicy'] = '<h2>Acme Privacy</h2><p>We collect nothing.</p>'
    const modal = openLegalModal('Privacy Policy')
    // Registered content branch renders the rich text inside a <div>.
    expect(modal.firstElementChild?.tagName).toBe('DIV')
    expect(modal.firstElementChild?.innerHTML).toContain('<h2>Acme Privacy</h2>')
    // The placeholder must NOT appear once real content exists.
    expect(modal.textContent).not.toContain('has not been configured yet')
  })

  it('interpolates {{appName}} into registered terms HTML', () => {
    catalog['content.termsOfService'] = '<p>These terms govern {{appName}}.</p>'
    const modal = openLegalModal('Terms of Service')
    expect(modal.firstElementChild?.tagName).toBe('DIV')
    expect(modal.firstElementChild?.innerHTML).toContain('These terms govern Acme.')
    expect(modal.textContent).not.toContain('has not been configured yet')
  })
})

describe('LegalModal standalone usage', () => {
  it('awaits loadContent before opening and renders composed children', async () => {
    const loadContent = vi.fn(async (key: 'privacyPolicy' | 'termsOfService') => {
      catalog[`content.${key}`] = '<p>Terms for {{appName}}.</p>'
    })
    const { container } = render(
      createElement(
        LegalModal,
        {
          document: 'termsOfService',
          onClose: () => {},
          appName: 'Acme',
          loadContent,
        },
        createElement('span', { 'data-extra': 'yes' }, 'Extra note'),
      ),
    )
    expect(loadContent).toHaveBeenCalledWith('termsOfService')
    await waitFor(() => {
      expect(container.querySelector('[data-modal]')).not.toBeNull()
    })
    const modal = container.querySelector<HTMLElement>('[data-modal]')!
    expect(modal.textContent).toContain('Terms for Acme.')
    expect(modal.querySelector('[data-extra="yes"]')?.textContent).toBe('Extra note')
  })

  it('switches documents in-place for same-site legal cross-links without hijacking third-party links', () => {
    catalog['content.privacyPolicy'] =
      '<p>See <a href="https://acme.example/terms-of-service/" target="_blank">Terms &amp; Conditions</a> and <a href="https://thirdparty.example/privacy" target="_blank">Third Party</a>.</p>'
    catalog['content.termsOfService'] =
      '<p>Read our <a href="https://www.acme.example/privacy-policy/" target="_blank">Privacy Policy</a>.</p>'

    const onDocumentChange = vi.fn()
    const { container, rerender } = render(
      createElement(LegalModal, {
        document: 'privacyPolicy',
        onDocumentChange,
        onClose: () => {},
        appName: 'Acme',
        siteHref: 'https://acme.example',
      }),
    )

    const termsLink = container.querySelector<HTMLAnchorElement>('a[href*="terms-of-service"]')!
    const termsEvent = new MouseEvent('click', { bubbles: true, cancelable: true })
    termsLink.dispatchEvent(termsEvent)
    expect(termsEvent.defaultPrevented).toBe(true)
    expect(onDocumentChange).toHaveBeenCalledWith('termsOfService')

    const thirdPartyLink = container.querySelector<HTMLAnchorElement>(
      'a[href="https://thirdparty.example/privacy"]',
    )!
    const thirdPartyEvent = new MouseEvent('click', { bubbles: true, cancelable: true })
    thirdPartyLink.dispatchEvent(thirdPartyEvent)
    expect(thirdPartyEvent.defaultPrevented).toBe(false)
    expect(onDocumentChange).toHaveBeenCalledTimes(1)

    rerender(
      createElement(LegalModal, {
        document: 'termsOfService',
        onDocumentChange,
        onClose: () => {},
        appName: 'Acme',
        siteHref: 'https://acme.example',
      }),
    )
    const privacyLink = container.querySelector<HTMLAnchorElement>('a[href*="privacy-policy"]')!
    const privacyEvent = new MouseEvent('click', { bubbles: true, cancelable: true })
    privacyLink.dispatchEvent(privacyEvent)
    expect(privacyEvent.defaultPrevented).toBe(true)
    expect(onDocumentChange).toHaveBeenLastCalledWith('privacyPolicy')
  })
})
