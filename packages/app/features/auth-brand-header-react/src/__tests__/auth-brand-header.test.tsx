import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'

// A Proxy ClassMap that gives each accessed member a `cm-` prefixed token (e.g.
// `cm-authBrandHeaderTagline`), so tests can assert *which* cm.* member a class
// came from without naming the class of any styling library: the prefix keeps a
// member whose name is also a class (`cm-uppercase`) apart from it. It also
// records every token it handed out: a class in the markup that is not one of
// them was written by the component or the caller.
const given = vi.hoisted(() => new Set<string>())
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
        const token = `cm-${String(prop)}`
        given.add(token)
        return (..._args: unknown[]) => token
      },
    }
    return new Proxy({}, handler)
  },
}))

vi.mock('@molecule/app-react', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useTranslation: () => ({
    // Mirrors real i18next: with no resource for the key, the (interpolated)
    // defaultValue is returned — so `{{appName}}` is substituted from `values`.
    // The header's appName/tagline keys pass the prop as the interpolation
    // value, so a `{{…}}` canonical renders the per-app brand through.
    t: (key: string, values?: Record<string, unknown>, opts?: { defaultValue?: string }) => {
      const resolved = opts?.defaultValue ?? key
      return resolved.replace(/\{\{(\w+)\}\}/g, (_m, name: string) => String(values?.[name] ?? ''))
    },
  }),
}))

const { AuthBrandHeader, AuthBrandHeaderChip, AuthBrandHeaderWordmark, AuthBrandHeaderTagline } =
  await import('../AuthBrandHeader.js')

const html = (el: Parameters<typeof renderToStaticMarkup>[0]): string => renderToStaticMarkup(el)

/** The class tokens the markup carries, from every `class="…"` attribute. */
function classTokens(markup: string): string[] {
  return Array.from(markup.matchAll(/\sclass="([^"]*)"/g)).flatMap(([, value]) =>
    value.split(/\s+/),
  )
}

describe('AuthBrandHeader (preset mode)', () => {
  it('renders the appName in an <h1> and the tagline in a <p>', () => {
    const markup = html(createElement(AuthBrandHeader, { appName: 'Acme', tagline: 'Ship faster' }))
    expect(markup).toContain('<h1')
    expect(markup).toContain('Acme')
    expect(markup).toContain('<p')
    expect(markup).toContain('Ship faster')
  })

  it('renders the gradient icon chip when an icon is supplied and omits it otherwise', () => {
    const withIcon = html(
      createElement(AuthBrandHeader, { appName: 'A', tagline: 'T', icon: 'rocket_launch' }),
    )
    expect(withIcon).toContain('cm-iconGlyphFont')
    expect(withIcon).toContain('rocket_launch')
    const without = html(createElement(AuthBrandHeader, { appName: 'A', tagline: 'T' }))
    expect(without).not.toContain('cm-iconGlyphFont')
  })

  it('applies the wordmarkColor as an inline color on the <h1>', () => {
    const markup = html(
      createElement(AuthBrandHeader, { appName: 'A', tagline: 'T', wordmarkColor: '#ff0000' }),
    )
    expect(markup).toContain('color:#ff0000')
  })

  it('appends className onto the <header> wrapper', () => {
    const markup = html(
      createElement(AuthBrandHeader, { appName: 'A', tagline: 'T', className: 'extra-cls' }),
    )
    expect(markup).toContain('extra-cls')
  })

  it('omits the tagline element when tagline is missing or blank and honors wordmarkAs', () => {
    const markup = html(
      createElement(AuthBrandHeader, { appName: 'Acme', tagline: '   ', wordmarkAs: 'span' }),
    )
    expect(markup).toContain('<span')
    expect(markup).not.toContain('<h1')
    expect(markup).not.toContain('<p')
  })
})

describe('AuthBrandHeader (children mode)', () => {
  it('renders children verbatim inside the wrapper <div> and ignores preset props', () => {
    const markup = html(
      createElement(AuthBrandHeader, {
        appName: 'IgnoredName',
        tagline: 'IgnoredTagline',
        children: createElement('div', { 'data-custom': '' }, 'Bespoke'),
      }),
    )
    expect(markup).toContain('<div')
    expect(markup).toContain('data-custom=""')
    expect(markup).toContain('Bespoke')
    expect(markup).not.toContain('IgnoredName')
    expect(markup).not.toContain('IgnoredTagline')
  })
})

describe('AuthBrandHeaderChip', () => {
  it('renders the icon and applies chipGradient + square shape', () => {
    const markup = html(
      createElement(AuthBrandHeaderChip, {
        icon: 'star',
        chipGradient: 'linear-gradient(red, blue)',
        chipShape: 'square',
      }),
    )
    expect(markup).toContain('star')
    expect(markup).toContain('background:linear-gradient(red, blue)')
    expect(markup).toContain('cm-authBrandHeaderChipSquare')
  })

  it('falls back to the primary background when no chipGradient is supplied so the white icon stays visible', () => {
    const markup = html(createElement(AuthBrandHeaderChip, { icon: 'description' }))
    expect(markup).toContain('description')
    // Whole tokens: `cm-bgPrimary` is the start of `cm-bgPrimarySubtle`.
    expect(classTokens(markup)).toContain('cm-bgPrimary')
    expect(markup).not.toContain('background:')
  })

  it('omits the primary background fallback when chipGradient supplies its own background', () => {
    const markup = html(
      createElement(AuthBrandHeaderChip, {
        icon: 'description',
        chipGradient: 'linear-gradient(red, blue)',
      }),
    )
    // Whole tokens: `cm-bgPrimary` is the start of `cm-bgPrimarySubtle`.
    expect(classTokens(markup)).not.toContain('cm-bgPrimary')
    expect(markup).toContain('background:linear-gradient(red, blue)')
  })
})

describe('AuthBrandHeaderWordmark', () => {
  it('renders children in an <h1> and appends className + inline color', () => {
    const markup = html(
      createElement(AuthBrandHeaderWordmark, {
        children: 'Refract',
        color: '#7c3aed',
        className: 'custom-wordmark',
      }),
    )
    expect(markup).toContain('<h1')
    expect(markup).toContain('Refract')
    expect(markup).toContain('custom-wordmark')
    expect(markup).toContain('color:#7c3aed')
  })

  it('includes the wordmark ink by default so it stays legible in both themes', () => {
    const markup = html(createElement(AuthBrandHeaderWordmark, { children: 'Reverb' }))
    expect(markup).toContain('cm-authBrandHeaderWordmark')
  })

  it('renders an alternate semantic tag when `as` is provided', () => {
    const markup = html(createElement(AuthBrandHeaderWordmark, { as: 'h2', children: 'Reverb' }))
    expect(markup).toContain('<h2')
    expect(markup).not.toContain('<h1')
  })
})

describe('AuthBrandHeaderTagline', () => {
  it('renders children in a <p> and appends className', () => {
    // A caller's class under an invented token: the tagline must forward it.
    const markup = html(
      createElement(AuthBrandHeaderTagline, { children: 'Ship faster', className: 'tagline-cls' }),
    )
    expect(markup).toContain('<p')
    expect(markup).toContain('Ship faster')
    expect(markup).toContain('cm-authBrandHeaderTagline')
    expect(markup).toContain('tagline-cls')
  })
})
