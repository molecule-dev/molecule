import type { ReactNode } from 'react'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { createRichTranslator, createSimpleI18nProvider } from '@molecule/app-i18n'

import type { PlanUpdatedPageProps } from '../PlanUpdatedPage.js'

// `useAuth` is hoisted so individual tests can flip `initialized`.
const { mockUseAuth, mockUseVerifyPaymentReturn } = vi.hoisted(() => ({
  mockUseAuth: vi.fn(),
  mockUseVerifyPaymentReturn: vi.fn(),
}))

// `getClassMap()` → a Proxy: every access yields its key as a token — callable
// for method-style props (`cm.stack(4)`) and also usable bare (`cm.prose`).
// `cn(...)` joins tokens, calling any function-valued args first so bare
// property tokens survive.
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

// Resolve both kinds of translation through the same small test catalog.
vi.mock('@molecule/app-react', async (importOriginal) => {
  const i18n = createSimpleI18nProvider()
  i18n.addTranslations('en', {
    'content.privacyPolicy': '<p>Privacy Policy for {{appName}}.</p>',
    'content.termsOfService': '<p>These terms govern your use of {{appName}}.</p>',
  })
  return {
    ...(await importOriginal<Record<string, unknown>>()),
    useTranslation: () => ({ t: i18n.t }),
    useRichTranslation: () => createRichTranslator(i18n.t),
    useAuth: mockUseAuth,
    useVerifyPaymentReturn: mockUseVerifyPaymentReturn,
  }
})

vi.mock('@molecule/app-ui-react', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  Button: ({
    children,
    onClick: _onClick,
    variant: _variant,
    size: _size,
    ...rest
  }: Record<string, unknown> & { children?: ReactNode }) =>
    createElement('button', { 'data-button': '', ...rest }, children),
  Flex: ({ children }: { children?: ReactNode }) =>
    createElement('div', { 'data-flex': '' }, children),
  Spinner: () => createElement('span', { 'data-spinner': '' }),
  // Render the body unconditionally: renderToStaticMarkup can't drive the
  // open/close state, so the modal content is always present in the markup.
  Modal: ({ children }: { children?: ReactNode }) =>
    createElement('div', { 'data-modal': '' }, children),
}))

vi.mock('@molecule/app-react/link', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  Link: ({ to, children }: { to: string; children?: ReactNode }) =>
    createElement('a', { href: to }, children),
}))

const {
  ContentPageShell,
  ContentPageShellBody,
  ContentPageShellEyebrow,
  ContentPageShellHero,
  ContentPageShellSubtitle,
  ContentPageShellTitle,
} = await import('../ContentPageShell.js')
const { LegalContentPage } = await import('../LegalContentPage.js')
const { LegalModalLinks } = await import('../LegalModalLinks.js')
const { LegalPageLayout } = await import('../LegalPageLayout.js')
const { LegalPageSection } = await import('../LegalPageSection.js')
const { PlanUpdatedPage } = await import('../PlanUpdatedPage.js')
const { PrivacyPage } = await import('../PrivacyPage.js')
const { TermsPage } = await import('../TermsPage.js')

const html = (el: Parameters<typeof renderToStaticMarkup>[0]): string => renderToStaticMarkup(el)

beforeEach(() => {
  vi.resetAllMocks()
  mockUseAuth.mockReturnValue({ state: { initialized: true } })
  mockUseVerifyPaymentReturn.mockReturnValue({
    status: 'idle',
    isReturn: false,
    provider: null,
    transactionId: null,
    error: null,
    retry: vi.fn(),
  })
})

describe('LegalPageLayout', () => {
  it('renders the title inside an <h1>', () => {
    const markup = html(createElement(LegalPageLayout, { title: 'Terms', children: null }))
    expect(markup).toContain('<h1')
    expect(markup).toContain('Terms')
  })

  it('renders its children in the body wrapper', () => {
    const markup = html(
      createElement(LegalPageLayout, {
        title: 'Privacy',
        children: createElement('p', { 'data-body': '' }, 'hello'),
      }),
    )
    expect(markup).toContain('data-body=""')
    expect(markup).toContain('hello')
  })

  it('sets data-mol-id on the <main> when supplied', () => {
    const markup = html(
      createElement(LegalPageLayout, { title: 'T', children: null, dataMolId: 'page-x' }),
    )
    expect(markup).toContain('data-mol-id="page-x"')
  })

  it('uses mainClassName verbatim when supplied (no container tokens)', () => {
    const markup = html(
      createElement(LegalPageLayout, { title: 'T', children: null, mainClassName: 'custom-main' }),
    )
    expect(markup).toContain('custom-main')
    expect(markup).not.toContain('container')
  })

  it('uses bodyClassName verbatim when supplied (no prose token)', () => {
    const markup = html(
      createElement(LegalPageLayout, { title: 'T', children: null, bodyClassName: 'custom-body' }),
    )
    expect(markup).toContain('custom-body')
    expect(markup).not.toContain('prose')
  })

  it('falls back to ClassMap container + prose tokens with no overrides', () => {
    const markup = html(createElement(LegalPageLayout, { title: 'T', children: null }))
    expect(markup).toContain('container')
    expect(markup).toContain('prose')
  })
})

describe('LegalPageSection', () => {
  it('renders the title inside an <h2>', () => {
    const markup = html(createElement(LegalPageSection, { title: 'Section A', children: null }))
    expect(markup).toContain('<h2')
    expect(markup).toContain('Section A')
  })

  it('renders its children', () => {
    const markup = html(
      createElement(LegalPageSection, {
        title: 'S',
        children: createElement('p', { 'data-p': '' }, 'body text'),
      }),
    )
    expect(markup).toContain('data-p=""')
    expect(markup).toContain('body text')
  })

  it('wraps everything in a <section>', () => {
    const markup = html(createElement(LegalPageSection, { title: 'S', children: null }))
    expect(markup.startsWith('<section')).toBe(true)
  })
})

describe('PlanUpdatedPage', () => {
  it('renders only a Spinner while auth is uninitialized', () => {
    mockUseAuth.mockReturnValue({ state: { initialized: false } })
    const markup = html(createElement(PlanUpdatedPage))
    expect(markup).toContain('data-spinner=""')
    expect(markup).not.toContain('data-mol-id="page-plan-updated"')
  })

  it('renders the confirmation once auth is initialized', () => {
    const markup = html(createElement(PlanUpdatedPage))
    expect(markup).toContain('data-mol-id="page-plan-updated"')
    expect(markup).toContain('Your plan has been updated.')
    expect(markup).toContain('Thank you!')
    expect(markup).toContain('Return to Home')
    expect(markup).not.toContain('data-spinner')
  })

  // The buyer's plan is granted by the confirmation call this page makes, so
  // a thank-you rendered while it is still in flight (or after it failed)
  // tells them they paid for something they did not get.
  it('shows the spinner, not a thank-you, while the purchase is being confirmed', () => {
    mockUseVerifyPaymentReturn.mockReturnValue({
      status: 'verifying',
      isReturn: true,
      provider: 'stripe',
      transactionId: 'cs_live_1',
      error: null,
      retry: vi.fn(),
    })
    const markup = html(createElement(PlanUpdatedPage))
    expect(markup).toContain('data-spinner=""')
    expect(markup).not.toContain('Thank you!')
  })

  it('offers a retry instead of a thank-you when confirmation fails', () => {
    const retry = vi.fn()
    mockUseVerifyPaymentReturn.mockReturnValue({
      status: 'failed',
      isReturn: true,
      provider: 'stripe',
      transactionId: 'cs_live_1',
      error: new Error('502'),
      retry,
    })
    const markup = html(createElement(PlanUpdatedPage))
    expect(markup).toContain('data-mol-id="plan-updated-error"')
    expect(markup).toContain('We could not confirm your payment yet.')
    expect(markup).toContain('data-mol-id="plan-updated-retry"')
    expect(markup).not.toContain('Thank you!')
  })

  it('links the action button to "/" by default', () => {
    const markup = html(createElement(PlanUpdatedPage))
    expect(markup).toContain('href="/"')
    expect(markup).toContain('data-button=""')
  })

  it('honours a custom actionHref', () => {
    const markup = html(
      createElement<PlanUpdatedPageProps>(PlanUpdatedPage, { actionHref: '/dashboard' }),
    )
    expect(markup).toContain('href="/dashboard"')
  })

  it('honours custom message / thankYou / action default text', () => {
    const markup = html(
      createElement<PlanUpdatedPageProps>(PlanUpdatedPage, {
        messageDefault: 'Subscription changed.',
        thankYouDefault: 'Cheers!',
        actionDefault: 'Go back',
      }),
    )
    expect(markup).toContain('Subscription changed.')
    expect(markup).toContain('Cheers!')
    expect(markup).toContain('Go back')
  })
})

describe('PrivacyPage', () => {
  it('renders the default "Privacy" title and boilerplate intro', () => {
    const markup = html(createElement(PrivacyPage, {}))
    expect(markup).toContain('Privacy')
    expect(markup).toContain('This is the Privacy page')
    expect(markup).toContain('data-mol-id="page-privacy"')
  })

  it('renders supplied children instead of the boilerplate intro', () => {
    const markup = html(
      createElement(PrivacyPage, { children: createElement('p', { 'data-real': '' }, 'real') }),
    )
    expect(markup).toContain('data-real=""')
    expect(markup).not.toContain('This is the Privacy page')
  })

  it('honours a custom titleDefault', () => {
    const markup = html(createElement(PrivacyPage, { titleDefault: 'Datenschutz' }))
    expect(markup).toContain('Datenschutz')
  })
})

describe('TermsPage', () => {
  it('renders the default "Terms" title and boilerplate intro', () => {
    const markup = html(createElement(TermsPage, {}))
    expect(markup).toContain('Terms')
    expect(markup).toContain('This is the Terms page')
    expect(markup).toContain('data-mol-id="page-terms"')
  })

  it('renders supplied children instead of the boilerplate intro', () => {
    const markup = html(
      createElement(TermsPage, { children: createElement('p', { 'data-real': '' }, 'real') }),
    )
    expect(markup).toContain('data-real=""')
    expect(markup).not.toContain('This is the Terms page')
  })

  it('honours a custom titleDefault', () => {
    const markup = html(createElement(TermsPage, { titleDefault: 'Nutzungsbedingungen' }))
    expect(markup).toContain('Nutzungsbedingungen')
  })
})

describe('LegalModalLinks (in-place modals)', () => {
  it('interpolates appName into BOTH the privacy and terms modal bodies', () => {
    const markup = html(createElement(LegalModalLinks, { appName: 'Acme' }))
    // The terms modal previously dropped `appName`, leaving `{{appName}}`
    // literal — this is the regression the fix addresses.
    expect(markup).toContain('These terms govern your use of Acme.')
    // The privacy modal already interpolated; it must still work.
    expect(markup).toContain('Privacy Policy for Acme.')
    // No unsubstituted placeholder may reach the rendered output.
    expect(markup).not.toContain('{{appName}}')
  })

  it('leaves the terms placeholder unsubstituted when no appName is supplied', () => {
    const markup = html(createElement(LegalModalLinks, {}))
    // Proves the content genuinely carries `{{appName}}` (so the positive test
    // is not vacuous) and that substitution is driven by the passed value.
    expect(markup).toContain('These terms govern your use of {{appName}}.')
  })
})

describe('legal content {{appName}} is HTML-escaped before entering legal HTML', () => {
  it('a markup-carrying appName renders inert on the content page', () => {
    const markup = html(
      createElement(LegalContentPage, {
        kind: 'privacy',
        appName: 'Acme<img src=x onerror=alert(1)><script>evil()</script>',
      }),
    )
    expect(markup).toContain('&lt;script&gt;')
    expect(markup).toContain('&lt;img')
    expect(markup).not.toContain('<script>evil')
  })

  it('a markup-carrying appName renders inert in the legal modals too', () => {
    const markup = html(
      createElement(LegalModalLinks, {
        appName: 'Acme<img src=x onerror=alert(1)><script>evil()</script>',
      }),
    )
    expect(markup).toContain('&lt;script&gt;')
    expect(markup).not.toContain('<script>evil')
  })
})

describe('LegalContentPage (standalone bonded pages)', () => {
  it('interpolates appName into the terms body', () => {
    const markup = html(createElement(LegalContentPage, { kind: 'terms', appName: 'Acme' }))
    expect(markup).toContain('These terms govern your use of Acme.')
    expect(markup).not.toContain('{{appName}}')
  })

  it('interpolates appName into the privacy body', () => {
    const markup = html(createElement(LegalContentPage, { kind: 'privacy', appName: 'Acme' }))
    expect(markup).toContain('Privacy Policy for Acme.')
    expect(markup).not.toContain('{{appName}}')
  })
})

describe('composability (children + className + ContentPageShell sub-components)', () => {
  it('renders children and merges className across legal page components', () => {
    const shell = html(
      createElement(ContentPageShell, { className: 'shell-cls' }, createElement('p', null, 'Body')),
    )
    expect(shell).toContain('shell-cls')

    const content = html(
      createElement(
        LegalContentPage,
        { kind: 'privacy', appName: 'Acme', className: 'lcp-cls' },
        createElement('p', { 'data-extra': '' }, 'Extra note'),
      ),
    )
    expect(content).toContain('lcp-cls')
    expect(content).toContain('Extra note')

    const links = html(
      createElement(
        LegalModalLinks,
        { appName: 'Acme', linkClassName: 'base-link', className: 'extra-link' },
        createElement('span', { 'data-cookie': '' }, 'Cookies'),
      ),
    )
    expect(links).toContain('base-link')
    expect(links).toContain('extra-link')
    expect(links).toContain('Cookies')

    const layout = html(
      createElement(
        LegalPageLayout,
        { title: 'Legal', className: 'layout-cls' },
        createElement(
          LegalPageSection,
          { title: 'Section', className: 'sec-cls' },
          createElement('p', null, 'Copy'),
        ),
      ),
    )
    expect(layout).toContain('layout-cls')
    expect(layout).toContain('sec-cls')

    const updated = html(
      createElement(
        PlanUpdatedPage,
        { className: 'plan-cls' },
        createElement('p', { 'data-receipt': '' }, 'Receipt sent'),
      ),
    )
    expect(updated).toContain('plan-cls')
    expect(updated).toContain('Receipt sent')

    expect(html(createElement(PrivacyPage, { className: 'priv-cls' }))).toContain('priv-cls')
    expect(html(createElement(TermsPage, { className: 'terms-cls' }))).toContain('terms-cls')
  })

  it('composes ContentPageShell compound sub-components with children and className', () => {
    const markup = html(
      createElement(
        ContentPageShell,
        { bare: true, className: 'custom-shell' },
        createElement(
          ContentPageShellHero,
          { className: 'hero-cls', dataMolId: 'cps-hero', containerSize: 'lg' },
          createElement(
            ContentPageShellEyebrow,
            { className: 'eyebrow-cls', dataMolId: 'cps-eyebrow' },
            'Legal',
          ),
          createElement(
            ContentPageShellTitle,
            { className: 'title-cls', dataMolId: 'cps-title' },
            'Policies',
          ),
          createElement(
            ContentPageShellSubtitle,
            { className: 'sub-cls', dataMolId: 'cps-sub' },
            'Updated today',
          ),
        ),
        createElement(
          ContentPageShellBody,
          { className: 'body-cls', dataMolId: 'cps-body' },
          createElement('p', null, 'Details'),
        ),
      ),
    )
    expect(markup).toContain('custom-shell')
    expect(markup).toContain('hero-cls')
    expect(markup).toContain('data-mol-id="cps-hero"')
    expect(markup).toContain('eyebrow-cls')
    expect(markup).toContain('Legal')
    expect(markup).toContain('title-cls')
    expect(markup).toContain('Policies')
    expect(markup).toContain('sub-cls')
    expect(markup).toContain('Updated today')
    expect(markup).toContain('body-cls')
    expect(markup).toContain('Details')
  })
})
