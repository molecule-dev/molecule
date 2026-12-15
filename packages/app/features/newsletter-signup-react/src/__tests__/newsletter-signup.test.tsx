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
    t: (_key: string, _values: unknown, opts?: { defaultValue?: string }) =>
      opts?.defaultValue ?? _key,
  }),
}))

vi.mock('@molecule/app-ui-react', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  Button: ({ children, disabled }: { children?: ReactNode; disabled?: boolean }) =>
    createElement('button', { 'data-button': '', disabled }, children),
  Input: ({
    placeholder,
    ['aria-label']: ariaLabel,
  }: {
    placeholder?: string
    'aria-label'?: string
  }) => createElement('input', { 'data-input': '', placeholder, 'aria-label': ariaLabel }),
}))

const {
  NewsletterSignup,
  NewsletterSignupDescription,
  NewsletterSignupError,
  NewsletterSignupSuccess,
  NewsletterSignupTitle,
} = await import('../index.js')

const html = (el: Parameters<typeof renderToStaticMarkup>[0]): string => renderToStaticMarkup(el)

describe('NewsletterSignup', () => {
  it('renders the email input and subscribe button', () => {
    const markup = html(createElement(NewsletterSignup, { onSubscribe: () => {} }))
    expect(markup).toContain('aria-label="Email"')
    expect(markup).toContain('Subscribe')
  })

  it('renders the default email placeholder and honours a custom one', () => {
    expect(html(createElement(NewsletterSignup, { onSubscribe: () => {} }))).toContain(
      'placeholder="Your email"',
    )
    const custom = html(
      createElement(NewsletterSignup, { onSubscribe: () => {}, placeholder: 'name@co.com' }),
    )
    expect(custom).toContain('placeholder="name@co.com"')
  })

  it('renders the title and description when present and omits them otherwise', () => {
    const full = html(
      createElement(NewsletterSignup, {
        onSubscribe: () => {},
        title: 'Stay in the loop',
        description: 'monthly digest',
      }),
    )
    expect(full).toContain('Stay in the loop')
    expect(full).toContain('monthly digest')
    const bare = html(createElement(NewsletterSignup, { onSubscribe: () => {} }))
    expect(bare).not.toContain('<h4')
  })

  it('honours a custom buttonLabel', () => {
    const markup = html(
      createElement(NewsletterSignup, { onSubscribe: () => {}, buttonLabel: 'Join now' }),
    )
    expect(markup).toContain('Join now')
    expect(markup).not.toContain('Subscribe')
  })

  it('forwards className onto the form', () => {
    const markup = html(
      createElement(NewsletterSignup, { onSubscribe: () => {}, className: 'ns-cls' }),
    )
    expect(markup).toContain('ns-cls')
  })

  it('renders children inside the form', () => {
    const markup = html(
      createElement(
        NewsletterSignup,
        { onSubscribe: () => {} },
        createElement('small', { 'data-consent': '' }, 'No spam ever'),
      ),
    )
    expect(markup).toContain('data-consent=""')
    expect(markup).toContain('No spam ever')
  })

  it('renders compound sub-components with children and className', () => {
    expect(
      html(createElement(NewsletterSignupTitle, { className: 't-cls', dataMolId: 'ns-t' }, 'News')),
    ).toContain('t-cls')
    expect(
      html(
        createElement(
          NewsletterSignupDescription,
          { className: 'd-cls', dataMolId: 'ns-d' },
          'Weekly digest',
        ),
      ),
    ).toContain('d-cls')
    const err = html(
      createElement(NewsletterSignupError, { className: 'e-cls', dataMolId: 'ns-e' }, 'Failed'),
    )
    expect(err).toContain('role="alert"')
    expect(err).toContain('e-cls')
    expect(
      html(
        createElement(
          NewsletterSignupSuccess,
          { className: 's-cls', dataMolId: 'ns-s' },
          'Subscribed!',
        ),
      ),
    ).toContain('s-cls')
  })
})
