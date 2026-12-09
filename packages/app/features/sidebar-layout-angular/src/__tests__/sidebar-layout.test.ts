// @vitest-environment jsdom
/**
 * Unit tests of `SidebarLayout` — the port of
 * `@molecule/app-sidebar-layout-react`'s own suite. The React suite renders the
 * component with mocked UI dependencies and asserts the markup; this port
 * mounts the same mocked tree through Angular's real renderer (the same
 * `createApplication` + JIT host approach the conformance kit's Angular
 * adapter uses) and asserts the same markup strings.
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

import { provideDomPlacement } from '@molecule/app-angular'

// The current location the `useRouterInstance` fake reads, so a test can move
// the active path before it renders.
const locationState = vi.hoisted(() => ({ pathname: '/dashboard' }))

// A Proxy ClassMap that echoes each accessed member name back as its token, so
// tests can assert *which* cm.* member a class came from (e.g. `cm-pageShell`,
// `cm-surface`, `cm-textMuted`) without naming the class of any styling library:
// the prefix keeps a member whose name is also a class (`cm-uppercase`) apart from
// it. It also records every token it handed out: a class in the markup that is not
// one of them was written by the component itself, which `ownClasses` finds.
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

// The router markers: `Link` renders an anchor, `RoutedView` renders the
// routed page, and the location is the current {@link locationState}. The
// binding's `t` resolves a key's inline English default; the nav label's own
// test file exercises a marking provider.
vi.mock('@molecule/app-angular', async (importOriginal) => {
  const { Component, Directive } = await import('@angular/core')
  const Link = Directive({
    selector: 'a[molLink]',
    standalone: true,
    inputs: ['molLink'],
    host: { '[attr.href]': 'molLink', 'data-link': '' },
  })(
    class MockLink {
      /** The link's destination. */
      molLink = ''
    },
  )
  const RoutedView = Component({
    changeDetection: ChangeDetectionStrategy.Eager,
    selector: 'mol-routed-view',
    standalone: true,
    template: '<div data-outlet=""></div>',
  })(
    class MockRoutedView {
      /** The routed view stub. */
      readonly stub = true
    },
  )
  return {
    ...(await importOriginal<Record<string, unknown>>()),
    Link,
    RoutedView,
    useRouterInstance: () => ({
      getLocation: () => ({ pathname: locationState.pathname, search: '', hash: '' }),
      subscribe: () => () => undefined,
    }),
    useTranslation: () => ({
      t: (
        key: string,
        _values: Record<string, unknown> | undefined,
        opts?: { defaultValue?: string },
      ) => opts?.defaultValue ?? key,
    }),
  }
})

const { SidebarLayout } = await import('../sidebar-layout.component.js')

/** A mounted spec host: its DOM, a props setter, and a teardown. */
interface Mounted {
  /** The host element whose children the component template produced. */
  readonly host: HTMLElement
  /** Merges props over the current ones and flushes change detection. */
  setProps(next: Record<string, unknown>): Promise<void>
  /** Destroys the app and removes the host. */
  destroy(): Promise<void>
}

/**
 * Mounts one standalone component through a JIT host template, written
 * exactly the way an Angular app would write it.
 *
 * @param template - The host template (the component element + projected content).
 * @param component - The component class under test.
 * @param props - The props object the template reads as `p['name']`.
 * @returns The mounted host.
 */
async function mount(
  template: string,
  component: Type<unknown>,
  props: Record<string, unknown> = {},
): Promise<Mounted> {
  const Host = Component({
    selector: 'mol-spec-host',
    standalone: true,
    imports: [component],
    changeDetection: ChangeDetectionStrategy.Eager,
    template,
  })(
    class SpecHost {
      /** The props the template binds. */
      p: Record<string, unknown> = props
    },
  )
  const appRef: ApplicationRef = await createApplication({
    providers: [provideZonelessChangeDetection(), provideDomPlacement()],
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
    setProps: async (next: Record<string, unknown>) => {
      ref.instance.p = { ...ref.instance.p, ...next }
      ref.changeDetectorRef.markForCheck()
      appRef.tick()
    },
    destroy: async () => {
      appRef.destroy()
      host.remove()
    },
  }
}

const mounted: Mounted[] = []

const navItems = [
  { to: '/dashboard', key: 'dashboard', label: 'Dashboard' },
  { to: '/settings', key: 'settings', label: 'Settings' },
]

/** Collects every class token the markup's `class="…"` attributes carry. */
function classTokens(markup: string): string[] {
  return Array.from(markup.matchAll(/\sclass="([^"]*)"/g)).flatMap(([, value]) =>
    value.split(/\s+/),
  )
}

/**
 * The distinct class tokens the markup carries that the ClassMap never gave, in order: with the
 * echoing ClassMap every `cm.*` call comes back as a member's name, so each of these the component
 * wrote itself.
 */
function ownClasses(markup: string): string[] {
  return Array.from(new Set(classTokens(markup).filter((token) => token && !given.has(token))))
}

/** The host template every case renders, with the props object's bindings. */
const template = (content = ''): string =>
  `<div mol-sidebar-layout [appName]="p['appName']" [logoTo]="p['logoTo']" [navItems]="p['navItems']" [navAriaLabel]="p['navAriaLabel']" [sidebarWidth]="p['sidebarWidth']" [sidebarWidthClass]="p['sidebarWidthClass']" [className]="p['className']" [dataMolId]="p['dataMolId']">${content}</div>`

const render = async (props: Record<string, unknown> = {}, content = ''): Promise<Mounted> => {
  const m = await mount(template(content), SidebarLayout as Type<unknown>, {
    navItems,
    ...props,
  })
  mounted.push(m)
  return m
}

afterEach(async () => {
  for (const m of mounted.splice(0)) await m.destroy()
  locationState.pathname = '/dashboard'
})

/**
 * The inner markup of the layout's `<main>`.
 *
 * @param markup - The rendered markup.
 * @returns The main content.
 */
const mainContent = (markup: string): string =>
  markup.match(/<main[^>]*>([\s\S]*)<\/main>/)?.[1] ?? ''

describe('SidebarLayout', () => {
  it('renders the brand link with the app name', async () => {
    const m = await render({ appName: 'Acme' })
    expect(m.host.innerHTML).toContain('data-link')
    expect(m.host.innerHTML).toContain('Acme')
  })

  it('renders a link per nav item with its label', async () => {
    const m = await render({ appName: 'Acme' })
    expect(m.host.innerHTML).toContain('Dashboard')
    expect(m.host.innerHTML).toContain('Settings')
    expect(m.host.innerHTML).toContain('data-mol-id="nav-dashboard"')
    expect(m.host.innerHTML).toContain('data-mol-id="nav-settings"')
  })

  it('marks the nav item matching the current path as aria-current', async () => {
    const m = await render({ appName: 'Acme' })
    expect(m.host.innerHTML.match(/aria-current="page"/g) ?? []).toHaveLength(1)
  })

  it('renders the routed page in main when it has no children', async () => {
    const m = await render({ appName: 'Acme' })
    expect(mainContent(m.host.innerHTML)).toContain('data-outlet')
  })

  it('renders its children instead of the routed page', async () => {
    const m = await render({ appName: 'Acme' }, '<p>Page body</p>')
    expect(mainContent(m.host.innerHTML)).toContain('<p>Page body</p>')
    expect(m.host.innerHTML).not.toContain('data-outlet')
  })

  it('renders the userMenu and themeToggle slots', async () => {
    const m = await render(
      { appName: 'Acme' },
      '<div slot="userMenu" data-user-menu></div><div slot="themeToggle" data-theme></div>',
    )
    expect(m.host.innerHTML).toContain('data-user-menu')
    expect(m.host.innerHTML).toContain('data-theme')
  })

  it('labels the nav region and forwards className', async () => {
    const m = await render({ appName: 'Acme', navAriaLabel: 'Main nav', className: 'sbl-cls' })
    expect(m.host.innerHTML).toContain('aria-label="Main nav"')
    expect(m.host.innerHTML).toContain('sbl-cls')
  })

  it('keeps a consumer list in order when an item is inserted in the middle of the userMenu slot', async () => {
    const m = await render(
      { appName: 'A', xs: ['a', 'c'] },
      `@for (x of p['xs']; track x) {<b slot="userMenu">{{ x }}</b>}`,
    )
    const shown = (): (string | null)[] =>
      Array.from(m.host.querySelectorAll('b')).map((el) => el.textContent)
    expect(shown()).toEqual(['a', 'c'])
    await m.setProps({ xs: ['a', 'b', 'c'] })
    expect(shown()).toEqual(['a', 'b', 'c'])
    await m.setProps({ xs: ['a', 'c'] })
    expect(shown()).toEqual(['a', 'c'])
  })

  it('shows and removes the bottom wrapper in the pass where the consumer @if adds and removes its content', async () => {
    const m = await render(
      { appName: 'A', on: false },
      `@if (p['on']) {<b slot="userMenu" data-user></b>}`,
    )
    const user = (): HTMLElement | null => m.host.querySelector('[data-user]')
    // No projected bottom slots: React renders no bottom container at all.
    expect(user()).toBeNull()
    await m.setProps({ on: true })
    expect(user()).not.toBeNull()
    expect(user()?.isConnected).toBe(true)
    await m.setProps({ on: false })
    expect(user()).toBeNull()
  })

  describe('ClassMap tokens (styling-agnostic)', () => {
    it('routes the shell / surfaces / borders through cm.* tokens', async () => {
      const m = await render({ appName: 'Acme' })
      // Angular's class binding applies tokens as a set, so the order React
      // emits is not observable here — each token is (whole tokens: one token
      // being the start of another must not satisfy the other's assertion).
      expect(classTokens(m.host.innerHTML)).toContain('cm-pageShell')
      expect(classTokens(m.host.innerHTML)).toContain('cm-surface')
      expect(classTokens(m.host.innerHTML)).toContain('cm-borderR')
      const withSlot = await render(
        { appName: 'Acme' },
        '<div slot="userMenu" data-user-menu></div>',
      )
      expect(classTokens(withSlot.host.innerHTML)).toContain('cm-borderT')
      expect(classTokens(m.host.innerHTML)).toContain('cm-pageShellContent')
    })

    it('styles the active vs inactive nav item with real theme tokens', async () => {
      const m = await render({ appName: 'Acme' })
      // Whole tokens, so only the member the assertion names satisfies it.
      const active = (
        m.host.querySelector('a[aria-current="page"]')?.getAttribute('class') ?? ''
      ).split(/\s+/)
      expect(active).toContain('cm-bgPrimaryContainer')
      expect(active).toContain('cm-textOnPrimaryContainer')
      const idle = (
        m.host.querySelector('nav a:not([aria-current])')?.getAttribute('class') ?? ''
      ).split(/\s+/)
      expect(idle).toContain('cm-textMuted')
      expect(idle).toContain('cm-link')
      expect(classTokens(m.host.innerHTML)).toContain('cm-roundedFull')
    })

    it('writes no class outside the ClassMap on any element', async () => {
      const m = await render({ appName: 'Acme' }, '<div slot="userMenu" data-user-menu></div>')
      expect(ownClasses(m.host.innerHTML)).toEqual([])
    })

    it('keeps the documented Material Symbols icon-font exception for nav icons', async () => {
      const m = await render({
        appName: 'Acme',
        navItems: [{ to: '/dashboard', key: 'dashboard', icon: 'dashboard', label: 'Dashboard' }],
      })
      expect(classTokens(m.host.innerHTML)).toContain('cm-iconGlyphFont')
      expect(m.host.innerHTML).toContain('>dashboard<')
    })
  })

  describe('stack-agnostic sidebar width', () => {
    it('defaults to the md preset (240px) applied via inline style, not a class', async () => {
      const m = await render({ appName: 'Acme' })
      expect(m.host.innerHTML).toMatch(/width:\s*240px/)
    })

    it('maps sidebarWidth presets to fixed pixel widths', async () => {
      expect((await render({ appName: 'A', sidebarWidth: 'sm' })).host.innerHTML).toMatch(
        /width:\s*208px/,
      )
      expect((await render({ appName: 'A', sidebarWidth: 'md' })).host.innerHTML).toMatch(
        /width:\s*240px/,
      )
      expect((await render({ appName: 'A', sidebarWidth: 'lg' })).host.innerHTML).toMatch(
        /width:\s*256px/,
      )
    })

    it('accepts an explicit pixel number', async () => {
      const m = await render({ appName: 'A', sidebarWidth: 300 })
      expect(m.host.innerHTML).toMatch(/width:\s*300px/)
    })

    it('parses the deprecated sidebarWidthClass to pixels without emitting the class', async () => {
      const m = await render({ appName: 'A', sidebarWidthClass: 'w-64' })
      expect(m.host.innerHTML).toMatch(/width:\s*256px/)
      expect(m.host.innerHTML).not.toContain('w-64')
    })

    it('lets sidebarWidth take precedence over the deprecated sidebarWidthClass', async () => {
      const m = await render({ appName: 'A', sidebarWidth: 'sm', sidebarWidthClass: 'w-64' })
      expect(m.host.innerHTML).toMatch(/width:\s*208px/)
      expect(m.host.innerHTML).not.toContain('width: 256px')
    })

    it('gives the main content area minWidth:0 so it can shrink in the flex row', async () => {
      const m = await render({ appName: 'Acme' })
      expect(m.host.innerHTML).toMatch(/min-width:\s*0px/)
    })
  })

  it("renders React's elements with no host or capture element of its own", async () => {
    const m = await mount(
      `<i>a</i><div mol-sidebar-layout [appName]="p['appName']">@if (p['hasBody']) {<p data-body>Page</p>}</div><i>b</i>`,
      SidebarLayout as Type<unknown>,
      { appName: 'Acme', hasBody: false },
    )
    mounted.push(m)
    const children = (): string[] =>
      Array.from(m.host.children).map((child) => child.tagName.toLowerCase())
    // The host IS React's root <div>; the wrapper stays between the siblings.
    expect(children()).toEqual(['i', 'div', 'i'])
    const layout = m.host.querySelector('[mol-sidebar-layout]') as HTMLElement
    const main = layout.querySelector('main') as HTMLElement
    // With no page body, the routed view renders in <main>.
    expect(main.querySelector('[data-outlet]')).not.toBeNull()
    await m.setProps({ hasBody: true })
    expect(children()).toEqual(['i', 'div', 'i'])
    // The page body is a direct child of <main> — no capture span remains.
    const body = m.host.querySelector('[data-body]') as HTMLElement
    expect(body.parentElement).toBe(main)
    expect(main.querySelector('[data-outlet]')).toBeNull()
  })
})
