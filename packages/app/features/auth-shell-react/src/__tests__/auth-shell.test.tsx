import type { ReactNode } from 'react'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'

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

vi.mock('@molecule/app-react', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useTranslation: () => ({
    // A marker provider: every key renders as «key», so text that bypassed
    // t() (a hardcoded default or literal) shows up as plain English.
    t: (key: string) => `«${key}»`,
  }),
}))

vi.mock('@molecule/app-react/link', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  Link: ({ to, children }: { to: string; children?: ReactNode }) =>
    createElement('a', { href: to, 'data-link': '' }, children),
}))

const { AuthFormStateProvider } = await import('../AuthFormStateProvider.js')
const {
  AuthShell,
  AuthShellContainer,
  AuthShellDecoration,
  AuthShellCard,
  AuthShellHeading,
  AuthShellFooter,
  AuthShellBackLink,
  AuthShellSplit,
  AuthShellSplitRow,
  AuthShellPanel,
  AuthShellCardColumn,
} = await import('../AuthShell.js')

const html = (el: Parameters<typeof renderToStaticMarkup>[0]): string => renderToStaticMarkup(el)

describe('AuthShellContainer', () => {
  it('renders its children and forwards className + style', () => {
    const markup = html(
      createElement(AuthShellContainer, {
        children: createElement('div', { 'data-c': '' }),
        className: 'cont-cls',
        style: { background: 'red' },
      }),
    )
    expect(markup).toContain('data-c=""')
    expect(markup).toContain('cont-cls')
    expect(markup).toContain('background:red')
  })
})

describe('AuthShellDecoration', () => {
  it('renders its children inside the non-interactive decoration layer', () => {
    const markup = html(
      createElement(AuthShellDecoration, { children: createElement('div', { 'data-orb': '' }) }),
    )
    expect(markup).toContain('data-orb=""')
    expect(markup).toContain('authShellDecoration')
  })

  it('forwards className on AuthShellDecoration', () => {
    const markup = html(
      createElement(AuthShellDecoration, {
        className: 'dec-cls',
        children: createElement('div', { 'data-orb': '' }),
      }),
    )
    expect(markup).toContain('dec-cls')
    expect(markup).toContain('authShellDecoration')
  })
})

describe('AuthShellCard', () => {
  it('renders its children and the dataMolId', () => {
    const markup = html(
      createElement(AuthShellCard, {
        children: createElement('div', { 'data-body': '' }),
        dataMolId: 'auth-card',
      }),
    )
    expect(markup).toContain('data-body=""')
    expect(markup).toContain('data-mol-id="auth-card"')
  })

  it('uses the default glass surface unless surfaceClassName overrides it', () => {
    const def = html(createElement(AuthShellCard, { children: 'x' }))
    expect(def).toContain('authShellCardSurface')
    const custom = html(
      createElement(AuthShellCard, { children: 'x', surfaceClassName: 'my-surface' }),
    )
    expect(custom).toContain('my-surface')
    expect(custom).not.toContain('authShellCardSurface')
  })
})

describe('AuthShellHeading', () => {
  it('renders the heading inside an <h1>', () => {
    const markup = html(createElement(AuthShellHeading, { heading: 'Sign in' }))
    expect(markup).toContain('<h1')
    expect(markup).toContain('Sign in')
  })

  it('renders the subheading and eyebrow when present and omits them otherwise', () => {
    const full = html(
      createElement(AuthShellHeading, {
        heading: 'H',
        subheading: 'welcome back',
        eyebrow: 'ACCOUNT',
      }),
    )
    expect(full).toContain('welcome back')
    expect(full).toContain('ACCOUNT')
    const bare = html(createElement(AuthShellHeading, { heading: 'H' }))
    expect(bare).not.toContain('welcome back')
    expect(bare).not.toContain('ACCOUNT')
  })

  it('renders children and forwards className on AuthShellHeading', () => {
    const markup = html(
      createElement(AuthShellHeading, {
        heading: 'Sign in',
        className: 'head-cls',
        children: createElement('span', { 'data-extra': '' }, 'extra'),
      }),
    )
    expect(markup).toContain('head-cls')
    expect(markup).toContain('data-extra=""')
    expect(markup).toContain('extra')
  })

  it('renders children without requiring heading on AuthShellHeading', () => {
    const markup = html(
      createElement(AuthShellHeading, {
        children: createElement('h2', { 'data-custom': '' }, 'Custom Title'),
      }),
    )
    expect(markup).toContain('Custom Title')
    expect(markup).not.toContain('<h1')
  })
})

describe('AuthShellFooter', () => {
  it('renders its children inside a <footer>', () => {
    const markup = html(
      createElement(AuthShellFooter, { children: createElement('span', { 'data-f': '' }) }),
    )
    expect(markup).toContain('<footer')
    expect(markup).toContain('data-f=""')
  })

  it('forwards className on AuthShellFooter', () => {
    const markup = html(
      createElement(AuthShellFooter, {
        className: 'foot-cls',
        children: createElement('span', { 'data-f': '' }),
      }),
    )
    expect(markup).toContain('foot-cls')
    expect(markup).toContain('authShellFooter')
  })
})

describe('AuthShellBackLink', () => {
  it('renders a Link to "/" with the default "Back to home" label', () => {
    const markup = html(createElement(AuthShellBackLink, {}))
    expect(markup).toContain('data-link=""')
    expect(markup).toContain('href="/"')
    expect(markup).toContain('«auth.backHome»')
  })

  it('takes the default label through i18n by default', () => {
    const markup = html(createElement(AuthShellBackLink, {}))
    // The marker provider renders every translated string as «key»; plain
    // English here would mean the label bypassed t().
    expect(markup).toContain('«auth.backHome»')
    expect(markup).not.toContain('Back to home')
  })

  it('falls back to the default label when the label is empty or blank', () => {
    // An empty or blank label would leave the link with no accessible name (the
    // glyph is aria-hidden), so it falls back to the translated default.
    for (const label of ['', '  ']) {
      const markup = html(createElement(AuthShellBackLink, { label }))
      expect(markup).toContain('«auth.backHome»')
    }
  })

  it('renders the arrow glyph aria-hidden so the label alone names the link', () => {
    const markup = html(createElement(AuthShellBackLink, {}))
    // The glyph is a Material Symbols ligature name — "arrow_back" paints a
    // left arrow — not text a screen reader should announce. The link's
    // accessible name is its t() label alone.
    expect(markup).toContain('aria-hidden="true">arrow_back</span>')
  })

  it('honours a custom destination and label', () => {
    const markup = html(createElement(AuthShellBackLink, { to: '/welcome', label: 'Go back' }))
    expect(markup).toContain('href="/welcome"')
    expect(markup).toContain('Go back')
    // An explicit label bypasses t(), so no marker wraps it.
    expect(markup).not.toContain('«')
  })

  it('renders children and forwards className on AuthShellBackLink', () => {
    const markup = html(
      createElement(AuthShellBackLink, {
        to: '/dashboard',
        className: 'back-cls',
        children: createElement('span', { 'data-custom-link': '' }, 'Return'),
      }),
    )
    expect(markup).toContain('back-cls')
    expect(markup).toContain('href="/dashboard"')
    expect(markup).toContain('data-custom-link=""')
    expect(markup).toContain('Return')
    expect(markup).not.toContain('«auth.backHome»')
  })
})

describe('AuthShellSplit', () => {
  it('renders its children (row + optional footer sibling) and forwards className', () => {
    const markup = html(
      createElement(AuthShellSplit, {
        className: 'split-cls',
        children: [
          createElement('div', { 'data-row': '', key: 'r' }),
          createElement('footer', { 'data-site-footer': '', key: 'f' }),
        ],
      }),
    )
    expect(markup).toContain('data-row=""')
    expect(markup).toContain('data-site-footer=""')
    expect(markup).toContain('split-cls')
  })
})

describe('AuthShellSplitRow', () => {
  it('renders its two column children and forwards className', () => {
    const markup = html(
      createElement(AuthShellSplitRow, {
        className: 'row-cls',
        children: [
          createElement('div', { 'data-panel': '', key: 'p' }),
          createElement('div', { 'data-col': '', key: 'c' }),
        ],
      }),
    )
    expect(markup).toContain('data-panel=""')
    expect(markup).toContain('data-col=""')
    expect(markup).toContain('row-cls')
  })
})

describe('AuthShellPanel', () => {
  it('renders its children inside the panel aside (hidden below lg) by default', () => {
    const markup = html(
      createElement(AuthShellPanel, { children: createElement('div', { 'data-brand': '' }) }),
    )
    expect(markup).toContain('<aside')
    expect(markup).toContain('data-brand=""')
    expect(markup).toContain('authShellPanel')
  })

  it('appends className alongside the shared panel collapse', () => {
    const markup = html(createElement(AuthShellPanel, { children: 'x', className: 'my-panel' }))
    expect(markup).toContain('my-panel')
    // The panel's below-lg collapse is the one universally-shared concern and always
    // applies; the app's className (width / gradient / padding) appends.
    expect(markup).toContain('authShellPanel')
  })
})

describe('AuthShellCardColumn', () => {
  it('renders its children inside a centered section and appends className', () => {
    const markup = html(
      createElement(AuthShellCardColumn, {
        children: createElement('div', { 'data-card': '' }),
        className: 'col-cls',
      }),
    )
    expect(markup).toContain('<section')
    expect(markup).toContain('data-card=""')
    expect(markup).toContain('col-cls')
  })

  it('renders as <main> when as="main" is passed', () => {
    const markup = html(createElement(AuthShellCardColumn, { children: 'x', as: 'main' }))
    expect(markup).toContain('<main')
    expect(markup).not.toContain('<section')
  })
})

describe('AuthShell (preset)', () => {
  it('renders the heading, children, and back link by default', () => {
    const markup = html(
      createElement(AuthShell, {
        heading: 'Welcome',
        subheading: 'sign in to continue',
        children: createElement('form', { 'data-form': '' }),
      }),
    )
    expect(markup).toContain('Welcome')
    expect(markup).toContain('sign in to continue')
    expect(markup).toContain('data-form=""')
    expect(markup).toContain('«auth.backHome»')
  })

  it("renders the back link's arrow glyph aria-hidden", () => {
    const markup = html(
      createElement(AuthShell, {
        heading: 'Welcome',
        subheading: 'sign in to continue',
        children: createElement('form', { 'data-form': '' }),
      }),
    )
    // The composed AuthShellBackLink hides its Material Symbols glyph from
    // the accessibility tree, exactly as the standalone primitive does.
    expect(markup).toContain('aria-hidden="true">arrow_back</span>')
  })

  it('renders the brand, decoration, and footer slots when supplied', () => {
    const markup = html(
      createElement(AuthShell, {
        heading: 'H',
        subheading: 'S',
        children: 'x',
        brand: createElement('div', { 'data-brand': '' }),
        decoration: createElement('div', { 'data-decoration': '' }),
        footer: createElement('div', { 'data-footer': '' }),
      }),
    )
    expect(markup).toContain('data-brand=""')
    expect(markup).toContain('data-decoration=""')
    expect(markup).toContain('data-footer=""')
  })

  it('hides the back link when showBackLink is false', () => {
    const markup = html(
      createElement(AuthShell, {
        heading: 'H',
        subheading: 'S',
        children: 'x',
        showBackLink: false,
      }),
    )
    expect(markup).not.toContain('«auth.backHome»')
    expect(markup).not.toContain('arrow_back')
  })

  it('forwards className and allows composing children without heading on AuthShell', () => {
    const markup = html(
      createElement(AuthShell, {
        className: 'shell-cls',
        showBackLink: false,
        children: createElement('div', { 'data-composed': '' }, 'Composed'),
      }),
    )
    expect(markup).toContain('shell-cls')
    expect(markup).toContain('data-composed=""')
    expect(markup).not.toContain('<h1')
  })
})

describe('AuthFormStateProvider', () => {
  it('forwards className when provided on AuthFormStateProvider', () => {
    const markup = html(
      createElement(AuthFormStateProvider, {
        className: 'provider-cls',
        children: createElement('span', { 'data-p': '' }, 'inner'),
      }),
    )
    expect(markup).toContain('provider-cls')
    expect(markup).toContain('data-p=""')
  })
})
