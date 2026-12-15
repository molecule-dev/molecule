// @vitest-environment jsdom
/**
 * Unit tests of the Angular `StorefrontTopNav` — the port of
 * `@molecule/app-storefront-chrome-react`'s own suite. The React suite renders
 * the component with mocked styling and plain-anchor router links; this port
 * mounts the same tree through Angular's real renderer (the `createApplication`
 * + JIT host approach the conformance kit's Angular adapter uses), with the
 * host element written exactly the way an Angular app would write it.
 *
 * @module
 */

import '@angular/compiler'
import {
  type ApplicationRef,
  ChangeDetectionStrategy,
  Component,
  type ComponentRef,
  createComponent,
  provideZonelessChangeDetection,
  type Type,
} from '@angular/core'
import { createApplication } from '@angular/platform-browser'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { createMemoryRouter } from '@molecule/app-routing'

// The same ClassMap proxy the React tests use: each accessed member echoes its
// token back, so the component needs no real styling bond.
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
        return (...args: unknown[]) => `mock-${token}-${args.join('-')}`
      },
    }
    return new Proxy({}, handler)
  },
}))

const { StorefrontAnnouncementBar } = await import('../storefront-announcement-bar.component.js')
const { StorefrontFooter } = await import('../storefront-footer.component.js')
const {
  StorefrontFooterBottom,
  StorefrontFooterBrand,
  StorefrontFooterColumn,
  StorefrontFooterColumnHeading,
  StorefrontFooterColumns,
  StorefrontFooterCopyright,
  StorefrontFooterTagline,
  StorefrontFooterTitle,
} = await import('../storefront-footer-parts.component.js')
const { StorefrontTopNav } = await import('../storefront-top-nav.component.js')
const { provideDomPlacement, provideRouter } = await import('@molecule/app-angular')

/** What a mount hands back to the test. */
interface Mounted {
  /** The host element (the component's DOM). */
  host: HTMLElement
  /** The running application (change detection is manual). */
  appRef: ApplicationRef
  /** Merges props over the current ones and flushes change detection. */
  set(next: Record<string, unknown>): void
  /** Destroys the app and removes the host. */
  destroy(): void
}

/** The host template: the component element with every input it reads. */
const topNavTemplate = `<header
  mol-storefront-top-nav
  [brand]="p['brand']"
  [isAuthenticated]="p['isAuthenticated']"
  [profileImageUrl]="p['profileImageUrl']"
  [profileInitials]="p['profileInitials']"
  [profileImageAlt]="p['profileImageAlt']"
  [authedMenu]="p['authedMenu']"
  [unauthedMenu]="p['unauthedMenu']"
  [onSignOut]="p['onSignOut']"
></header>`

/**
 * Mounts one standalone component through a JIT host template.
 *
 * @param template - The host template (the component element).
 * @param component - The component class under test.
 * @param props - The props object the template reads as `p['name']`.
 * @returns The mounted host.
 */
async function mount(
  template: string,
  component: Type<unknown> | Type<unknown>[],
  props: Record<string, unknown> = {},
): Promise<Mounted> {
  const imports = Array.isArray(component) ? component : [component]
  const Host = Component({
    selector: 'mol-spec-host',
    standalone: true,
    imports,
    changeDetection: ChangeDetectionStrategy.Eager,
    template,
  })(
    class SpecHost {
      /** The props the template binds. */
      p: Record<string, unknown> = props
    },
  )
  const appRef: ApplicationRef = await createApplication({
    providers: [
      provideZonelessChangeDetection(),
      provideDomPlacement(),
      provideRouter(createMemoryRouter({ initialEntries: ['/'] })),
    ],
  })
  const ref: ComponentRef<{ p: Record<string, unknown> }> = createComponent(Host, {
    environmentInjector: appRef.injector,
  })
  const host = ref.location.nativeElement as HTMLElement
  document.body.appendChild(host)
  appRef.attachView(ref.hostView)
  appRef.tick()
  return {
    host,
    appRef,
    set: (next: Record<string, unknown>) => {
      ref.instance.p = { ...ref.instance.p, ...next }
      ref.changeDetectorRef.markForCheck()
      appRef.tick()
    },
    destroy: () => {
      appRef.destroy()
      host.remove()
    },
  }
}

/** Mounts awaiting teardown. */
const mounted: Mounted[] = []

/**
 * Renders a {@link StorefrontTopNav} with the given props, tracked for teardown.
 *
 * @param props - The props to bind (over the defaults the tests assume).
 * @returns The mounted host.
 */
async function renderTopNav(props: Record<string, unknown> = {}): Promise<Mounted> {
  const m = await mount(topNavTemplate, StorefrontTopNav as Type<unknown>, {
    brand: 'Bazaar',
    isAuthenticated: false,
    ...props,
  })
  mounted.push(m)
  return m
}

/**
 * Clicks an element and runs change detection, as the browser's click would.
 *
 * @param m - The mounted host.
 * @param selector - The element to click.
 */
function click(m: Mounted, selector: string): void {
  m.host.querySelector<HTMLElement>(selector)?.click()
  m.appRef.tick()
}

afterEach(() => {
  for (const m of mounted.splice(0)) m.destroy()
  document.body.innerHTML = ''
})

describe('StorefrontTopNav account/sign-in menu reachability', () => {
  it('renders the sign-in menu entry point WITHOUT a profileImageUrl (default avatar icon)', async () => {
    const m = await renderTopNav({
      isAuthenticated: false,
      unauthedMenu: [
        { to: '/login', label: 'Sign in', dataMolId: 'nav-login' },
        { to: '/signup', label: 'Create account', dataMolId: 'nav-signup' },
      ],
    })

    const trigger = m.host.querySelector('[data-mol-id="profile-trigger-01"]')
    expect(trigger).not.toBeNull()
    // no avatar image, but a default avatar icon fallback is present
    expect(m.host.querySelector('img')).toBeNull()
    expect(m.host.querySelector('[data-icon="person"]')).not.toBeNull()

    // the menu is genuinely reachable: opening it reveals the sign-in links
    click(m, '[data-mol-id="profile-trigger-01"]')
    expect(m.host.textContent).toContain('Sign in')
    expect(m.host.textContent).toContain('Create account')
  })

  it('falls back to initials when profileInitials is set and no image', async () => {
    const m = await renderTopNav({
      brand: 'B',
      isAuthenticated: true,
      profileInitials: 'JD',
      authedMenu: [{ to: '/settings', label: 'My Account' }],
    })

    expect(m.host.querySelector('[data-mol-id="profile-trigger-01"]')).not.toBeNull()
    expect(m.host.textContent).toContain('JD')
    expect(m.host.querySelector('img')).toBeNull()
  })

  it('still renders the avatar image when profileImageUrl is present', async () => {
    const m = await renderTopNav({
      brand: 'B',
      isAuthenticated: true,
      profileImageUrl: '/me.png',
      profileImageAlt: 'Me',
      authedMenu: [{ to: '/settings', label: 'My Account' }],
    })

    const img = m.host.querySelector('img')
    expect(img).not.toBeNull()
    expect(img?.getAttribute('src')).toBe('/me.png')
    // entry point is still present alongside the avatar
    expect(m.host.querySelector('[data-mol-id="profile-trigger-01"]')).not.toBeNull()
  })

  it('opens the authed account menu (My Account + Sign Out) when signed in', async () => {
    const m = await renderTopNav({
      brand: 'B',
      isAuthenticated: true,
      authedMenu: [{ to: '/settings', label: 'My Account' }],
      onSignOut: () => undefined,
    })

    click(m, '[data-mol-id="profile-trigger-01"]')
    expect(m.host.textContent).toContain('My Account')
    expect(m.host.querySelector('[data-mol-id="profile-link-signout"]')).not.toBeNull()
  })

  it("renders React's elements with no host or capture element of its own", async () => {
    const m = await mount(
      `<i>a</i><header mol-storefront-top-nav [brand]="p['brand']">@if (p['on']) {<b slot="brand" data-brand>Brand</b>}</header><i>b</i>`,
      StorefrontTopNav as Type<unknown>,
      { brand: undefined, on: false },
    )
    mounted.push(m)
    const tags = (): string[] => Array.from(m.host.children).map((el) => el.tagName.toLowerCase())
    const brandLink = (): HTMLAnchorElement =>
      m.host.querySelector('a[data-mol-id="brand-logo-01"]') as HTMLAnchorElement
    // The host IS React's <header>; the brand capture span never reaches the page.
    expect(tags()).toEqual(['i', 'header', 'i'])
    expect(brandLink().querySelector('span')).toBeNull()
    expect(brandLink().querySelector('[data-brand]')).toBeNull()
    // Projected brand content renders bare inside the brand link.
    m.set({ on: true })
    expect(tags()).toEqual(['i', 'header', 'i'])
    expect(brandLink().querySelector('[data-brand]')).not.toBeNull()
    expect(brandLink().querySelector('span')).toBeNull()
  })
})

describe('Storefront chrome composability', () => {
  it('renders StorefrontAnnouncementBar children and merges className', async () => {
    const m = await mount(
      `<div mol-storefront-announcement-bar className="ann-custom"><span data-ann-child>Custom promo</span></div>`,
      StorefrontAnnouncementBar as Type<unknown>,
    )
    mounted.push(m)
    expect(m.host.firstElementChild?.getAttribute('class')).toContain('ann-custom')
    expect(m.host.querySelector('[data-ann-child]')?.textContent).toBe('Custom promo')
  })

  it('renders StorefrontTopNav children and merges className', async () => {
    const m = await mount(
      `<header mol-storefront-top-nav brand="Bazaar" [isAuthenticated]="false" className="nav-custom"><div data-nav-child>Quick search</div></header>`,
      StorefrontTopNav as Type<unknown>,
    )
    mounted.push(m)
    expect(m.host.querySelector('header')?.getAttribute('class')).toContain('nav-custom')
    expect(m.host.querySelector('[data-nav-child]')?.textContent).toBe('Quick search')
  })

  it('renders StorefrontFooter children directly without requiring legacy props', async () => {
    const m = await mount(
      `<footer mol-storefront-footer className="ftr-custom"><div data-ftr-child>Custom footer</div></footer>`,
      StorefrontFooter as Type<unknown>,
    )
    mounted.push(m)
    const footer = m.host.querySelector('footer')
    expect(footer?.getAttribute('class')).toContain('ftr-custom')
    expect(footer?.querySelector('[data-ftr-child]')?.textContent).toBe('Custom footer')
    expect(footer?.children.length).toBe(1)
  })

  it('renders StorefrontFooter compound sub-components with children and className', async () => {
    const m = await mount(
      `<footer mol-storefront-footer className="ftr-root">
        <div mol-storefront-footer-columns className="ftr-cols" dataMolId="cols">
          <div mol-storefront-footer-brand className="ftr-brand" dataMolId="brand">
            <div mol-storefront-footer-title className="ftr-title" dataMolId="title">Bazaar</div>
            <p mol-storefront-footer-tagline className="ftr-tag" dataMolId="tag">Thoughtful goods</p>
          </div>
          <div mol-storefront-footer-column className="ftr-col" dataMolId="col">
            <h4 mol-storefront-footer-column-heading className="ftr-head" dataMolId="head">Shop</h4>
          </div>
        </div>
        <div mol-storefront-footer-bottom className="ftr-bot" dataMolId="bot">
          <p mol-storefront-footer-copyright className="ftr-copy" dataMolId="copy">© Bazaar</p>
        </div>
      </footer>`,
      [
        StorefrontFooter as Type<unknown>,
        StorefrontFooterColumns as Type<unknown>,
        StorefrontFooterBrand as Type<unknown>,
        StorefrontFooterTitle as Type<unknown>,
        StorefrontFooterTagline as Type<unknown>,
        StorefrontFooterColumn as Type<unknown>,
        StorefrontFooterColumnHeading as Type<unknown>,
        StorefrontFooterBottom as Type<unknown>,
        StorefrontFooterCopyright as Type<unknown>,
      ],
    )
    mounted.push(m)
    for (const token of [
      'ftr-cols',
      'ftr-brand',
      'ftr-title',
      'ftr-tag',
      'ftr-col',
      'ftr-head',
      'ftr-bot',
      'ftr-copy',
      'Thoughtful goods',
    ]) {
      expect(m.host.innerHTML).toContain(token)
    }
  })
})
