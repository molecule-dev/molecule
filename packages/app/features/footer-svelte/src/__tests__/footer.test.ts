// @vitest-environment jsdom
/**
 * Unit tests for `AppFooter`, ported from `@molecule/app-footer-react`'s own
 * suite: the same behavioral assertions, rendered with a real mount (jsdom)
 * and the bonded ClassMap. React's `data-link` marker assertion becomes the
 * behavioral contract it stands for — an internal About link navigates
 * in-app through the router on an unmodified primary click.
 */
import '@molecule/app-framework-conformance/ui/setup'
import {
  type ComponentProps,
  createRawSnippet,
  flushSync,
  mount,
  type Snippet,
  unmount,
} from 'svelte'
import { afterEach, describe, expect, it } from 'vitest'

import { createSimpleI18nProvider, type I18nProvider } from '@molecule/app-i18n'
import { createMemoryRouter, type Router } from '@molecule/app-routing'
import { getClassMap } from '@molecule/app-ui'
import { createWebVersionProvider, setProvider as setVersionProvider } from '@molecule/app-version'

import type AppFooter from '../AppFooter.svelte'
import AppFooterHost from './AppFooterHost.svelte'

/** The i18n provider every footer mount sits inside (React's I18nProvider requirement). */
const i18n = createSimpleI18nProvider('en', [
  { code: 'en', name: 'English', direction: 'ltr', translations: {} },
  { code: 'es', name: 'Español', direction: 'ltr', translations: {} },
])

/** The router the current mount sits inside; recreated per test so each starts at `/`. */
let router: Router = createMemoryRouter({ initialEntries: ['/'] })

/** The currently mounted instance, unmounted in {@link afterEach}. */
let instance: ReturnType<typeof mount> | null = null

// Like React's `useVersion` mock (`state: { version: '2.0.0' }`): a bonded
// web provider reporting version 2.0.0.
const versionProvider = createWebVersionProvider()
versionProvider.setCurrentVersion({ buildId: '', version: '2.0.0' })
setVersionProvider(versionProvider)

/**
 * Unmounts the current instance and clears `document.body`.
 */
async function cleanupMount(): Promise<void> {
  if (instance) await unmount(instance)
  instance = null
  document.body.innerHTML = ''
}

/**
 * Mounts `AppFooter` in a router + i18n context, the way an app wires it.
 *
 * @param props - The footer props.
 * @param i18nProvider - Optional i18n provider override (defaults to the multi-locale provider).
 * @returns The rendered `<footer>` and the router backing the mount.
 */
function render(
  props: ComponentProps<typeof AppFooter>,
  i18nProvider: I18nProvider = i18n,
): {
  footer: HTMLElement | null
  router: Router
} {
  router = createMemoryRouter({ initialEntries: ['/'] })
  instance = mount(AppFooterHost, {
    target: document.body,
    props: {
      config: { router, i18n: i18nProvider },
      props,
    },
  })
  flushSync()
  return { footer: document.body.querySelector('footer'), router }
}

afterEach(async () => {
  await cleanupMount()
})

describe('AppFooter', () => {
  it('renders the About link with the interpolated app name', async () => {
    const { footer } = render({ appName: 'Acme', aboutHref: '/about' })
    expect(footer?.textContent).toContain('About Acme')
  })

  it('renders an external About href as a target=_blank anchor', async () => {
    const { footer } = render({ appName: 'Acme', aboutHref: 'https://acme.com' })
    const anchor = footer?.querySelector('a[href="https://acme.com"]')
    expect(anchor).not.toBeNull()
    expect(anchor?.getAttribute('target')).toBe('_blank')
    expect(anchor?.getAttribute('rel')).toBe('noopener noreferrer')
  })

  it('renders an internal About href as a router Link', async () => {
    const { footer, router: mountedRouter } = render({ appName: 'Acme', aboutHref: '/about' })
    const anchor = footer?.querySelector<HTMLAnchorElement>('a[href="/about"]')
    expect(anchor).not.toBeNull()
    // React asserts its react-router mock's `data-link` marker; the Svelte
    // binding's `Link` renders a plain `<a href>` with the router's click
    // handler and no marker attribute, so the same contract is asserted
    // behaviorally: an unmodified primary click is react-router's in-app
    // navigation case — the default is prevented and the router moves to
    // the href.
    const event = new MouseEvent('click', { bubbles: true, cancelable: true })
    anchor?.dispatchEvent(event)
    flushSync()
    expect(event.defaultPrevented).toBe(true)
    const location = mountedRouter.getLocation()
    expect(`${location.pathname}${location.search}`).toBe('/about')
  })

  it('renders Privacy/Terms as buttons in modal mode', async () => {
    const { footer } = render({ appName: 'Acme', aboutHref: '/about' })
    const labels = [...(footer?.querySelectorAll('button') ?? [])].map((button) =>
      button.textContent?.trim(),
    )
    expect(labels).toContain('Privacy Policy')
    expect(labels).toContain('Terms of Service')
  })

  it('renders Privacy/Terms as router Links in route mode', async () => {
    const { footer } = render({ appName: 'Acme', aboutHref: '/about', legalMode: 'route' })
    expect(footer).not.toBeNull()
    expect(footer!.querySelector('a[href="/privacy"]')).not.toBeNull()
    expect(footer!.querySelector('a[href="/terms"]')).not.toBeNull()
  })

  it('renders the language button and the version string', async () => {
    const { footer } = render({ appName: 'Acme', aboutHref: '/about' })
    const languageButton = footer?.querySelector('button[aria-label="Language"]')
    expect(languageButton).not.toBeNull()
    // The globe icon renders as the bonded SVG glyph.
    expect(languageButton!.querySelector('svg')).not.toBeNull()
    expect(languageButton?.textContent).toContain('English')
    expect(footer?.textContent).toContain('v2.0.0')
  })

  it('keeps the privacy/terms modals closed initially', async () => {
    render({ appName: 'Acme', aboutHref: '/about' })
    expect(document.body.querySelector('[role="dialog"]')).toBeNull()
  })

  it('sets data-mol-id and forwards className', async () => {
    const { footer } = render({
      appName: 'Acme',
      aboutHref: '/about',
      dataMolId: 'footer-x',
      className: 'ft-cls',
    })
    expect(footer?.getAttribute('data-mol-id')).toBe('footer-x')
    expect(footer?.getAttribute('class')).toContain('ft-cls')
  })

  it('renders custom children inside the footer element', async () => {
    const child: Snippet = createRawSnippet(() => ({
      render: () => '<span data-testid="footer-child">Custom link</span>',
    }))
    const { footer } = render({ appName: 'Acme', aboutHref: '/about', children: child })
    expect(footer?.querySelector('[data-testid="footer-child"]')?.textContent).toBe('Custom link')
  })

  it('supports inline variant without footerBar background', async () => {
    const cm = getClassMap()
    const { footer } = render({ appName: 'Acme', aboutHref: '/about', variant: 'inline' })
    expect(footer).not.toBeNull()
    const className = footer!.getAttribute('class') ?? ''
    const inlineFlex = cm.flex({ wrap: 'wrap', align: 'center', justify: 'around', gap: 'xs' })
    expect(className).toBe(
      cm.cn(cm.w('full'), inlineFlex, cm.sp('p', 1), cm.textSize('xs'), cm.textMuted),
    )
    expect(className).not.toBe(cm.footerBar)
    expect(className).toContain(inlineFlex)
  })

  it('supports external legal links, legalMode=none, omitted aboutHref, custom version, and version=false', async () => {
    const { footer: extFooter } = render({
      appName: 'Acme',
      legalMode: 'route',
      privacyTo: 'https://acme.com/privacy',
      termsTo: 'https://acme.com/terms',
      version: '3.1.4',
    })
    expect(extFooter).not.toBeNull()
    expect(extFooter!.textContent).not.toContain('About Acme')
    const privacyAnchor = extFooter!.querySelector('a[href="https://acme.com/privacy"]')
    expect(privacyAnchor).not.toBeNull()
    expect(privacyAnchor!.getAttribute('target')).toBe('_blank')
    expect(privacyAnchor!.getAttribute('rel')).toBe('noopener noreferrer')
    const termsAnchor = extFooter!.querySelector('a[href="https://acme.com/terms"]')
    expect(termsAnchor).not.toBeNull()
    expect(termsAnchor!.getAttribute('target')).toBe('_blank')
    expect(termsAnchor!.getAttribute('rel')).toBe('noopener noreferrer')
    expect(extFooter!.textContent).toContain('v3.1.4')

    await cleanupMount()

    const { footer: minimalFooter } = render({
      appName: 'Acme',
      legalMode: 'none',
      showLanguage: false,
      version: false,
    })
    expect(minimalFooter).not.toBeNull()
    expect(minimalFooter!.textContent).not.toContain('Privacy Policy')
    expect(minimalFooter!.textContent).not.toContain('Terms of Service')
    expect(minimalFooter!.querySelector('button[aria-label="Language"]')).toBeNull()
    expect(minimalFooter!.textContent).not.toContain('v2.0.0')
    expect(minimalFooter!.querySelectorAll('a, button, span').length).toBe(0)
  })

  it('auto-hides the language button when only one locale is registered unless showLanguage=true', async () => {
    const singleLocaleI18n = createSimpleI18nProvider('en', [
      { code: 'en', name: 'English', direction: 'ltr', translations: {} },
    ])
    const { footer: hiddenFooter } = render(
      { appName: 'Acme', aboutHref: '/about' },
      singleLocaleI18n,
    )
    expect(hiddenFooter).not.toBeNull()
    expect(hiddenFooter!.querySelector('button[aria-label="Language"]')).toBeNull()

    await cleanupMount()

    const { footer: forcedFooter } = render(
      { appName: 'Acme', aboutHref: '/about', showLanguage: true },
      singleLocaleI18n,
    )
    expect(forcedFooter).not.toBeNull()
    const languageButton = forcedFooter!.querySelector('button[aria-label="Language"]')
    expect(languageButton).not.toBeNull()
    expect(languageButton!.querySelector('svg')).not.toBeNull()
  })
})
