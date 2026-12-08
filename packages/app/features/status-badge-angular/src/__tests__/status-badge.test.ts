// @vitest-environment jsdom
/**
 * Unit tests of `StatusBadge` / `StatusPill` — ports of
 * `@molecule/app-status-badge-react`'s own suite. The React suite renders the
 * components with mocked UI dependencies and asserts the markup; these ports
 * mount the same mocked tree through Angular's real renderer (the same
 * `createApplication` + JIT host approach the conformance kit's Angular
 * adapter uses) and assert the same markup contract.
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

// A ClassMap proxy: `cn(...)` joins tokens (calling function-valued args
// first) and every member gets a `cm-` token, with `badge({ variant })`
// naming its argument (`cm-badge-success`) — the same mock the React suite
// installs. Every token handed out is recorded: a class in the markup that is
// not one of them was written by the component itself, which `ownClasses`
// finds.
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
        if (prop === 'badge') {
          return (opts?: { variant?: string }) => {
            const token = `cm-badge-${opts?.variant ?? 'default'}`
            given.add(token)
            return token
          }
        }
        const token = `cm-${String(prop)}`
        given.add(token)
        return (..._args: unknown[]) => token
      },
    }
    return new Proxy({}, handler)
  },
}))

const { StatusBadge } = await import('../status-badge.component.js')
const { StatusPill } = await import('../status-pill.component.js')

/** Every class token the markup carries, in document order. */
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

/**
 * The component's own host element.
 *
 * @param host - The spec host.
 * @param marker - The component selector's marker attribute.
 * @returns The component host element.
 */
const rootEl = (host: HTMLElement, marker: string): HTMLElement => {
  const el = host.querySelector(`[${marker}]`)
  if (!el) throw new Error(`no ${marker} element rendered`)
  return el as HTMLElement
}

const badgeTemplate = (content: string): string =>
  `<span mol-status-badge [kind]="p['kind']" [appearance]="p['appearance']" [className]="p['className']">${content}</span>`

const pillTemplate = `<span mol-status-pill [kind]="p['kind']" [dot]="p['dot']" [className]="p['className']">Pending</span>`

const mounted: Mounted[] = []

afterEach(async () => {
  for (const m of mounted.splice(0)) await m.destroy()
})

/**
 * Mounts a StatusBadge with the given props.
 *
 * @param props - Badge props.
 * @param content - Projected children (default `Open`).
 * @returns The mounted host.
 */
const renderBadge = async (
  props: Record<string, unknown> = {},
  content = 'Open',
): Promise<Mounted> => {
  const m = await mount(badgeTemplate(content), StatusBadge as Type<unknown>, props)
  mounted.push(m)
  return m
}

/**
 * Mounts a StatusPill with the given props.
 *
 * @param props - Pill props.
 * @returns The mounted host.
 */
const renderPill = async (props: Record<string, unknown> = {}): Promise<Mounted> => {
  const m = await mount(pillTemplate, StatusPill as Type<unknown>, props)
  mounted.push(m)
  return m
}

describe('StatusBadge', () => {
  it('renders the ui-appearance Badge by default with the kind-mapped color', async () => {
    const m = await renderBadge({ kind: 'success' })
    const root = rootEl(m.host, 'mol-status-badge')
    expect(root.getAttribute('class')).toContain('cm-badge-success')
    expect(root.textContent).toContain('Open')
  })

  it('maps the neutral kind to the secondary Badge color', async () => {
    const m = await renderBadge({ kind: 'neutral' }, 'Archived')
    expect(rootEl(m.host, 'mol-status-badge').getAttribute('class')).toContain('cm-badge-secondary')
  })

  it('renders a plain <span> pill (no Badge) for the uppercase-pill appearance', async () => {
    const m = await renderBadge({ kind: 'error', appearance: 'uppercase-pill' }, 'Failed')
    const root = rootEl(m.host, 'mol-status-badge')
    expect(root.tagName).toBe('SPAN')
    expect(root.getAttribute('class')).toContain('cm-uppercase')
    expect(root.textContent).toContain('Failed')
  })

  // Regression: the pill used to color through dead container-only tokens
  // that exist in no theme, so it rendered colorless. Every kind must now
  // color through `cm.badge({ variant })`, and nothing outside the ClassMap
  // may appear at all (the `ownClasses` sweep covers the dead tokens).
  it.each([
    ['success', 'cm-badge-success'],
    ['warning', 'cm-badge-warning'],
    ['error', 'cm-badge-error'],
    ['info', 'cm-badge-info'],
    ['neutral', 'cm-badge-secondary'],
  ] as const)(
    'colors the %s uppercase-pill through cm.badge({ variant })',
    async (kind, colorToken) => {
      const m = await renderBadge({ kind, appearance: 'uppercase-pill' }, 'X')
      expect(rootEl(m.host, 'mol-status-badge').getAttribute('class')).toContain(colorToken)
      expect(ownClasses(m.host.innerHTML)).toEqual([])
    },
  )

  it('renders the leading icon', async () => {
    const m = await renderBadge({}, '<i slot="icon" data-icon></i>X')
    const root = rootEl(m.host, 'mol-status-badge')
    expect(root.querySelector('[data-icon]')).not.toBeNull()
    // React renders the span wrapper around the icon.
    expect(root.firstElementChild?.tagName).toBe('SPAN')
    expect(root.firstElementChild?.contains(root.querySelector('[data-icon]'))).toBe(true)
  })

  it('omits the icon wrapper when no icon is projected', async () => {
    const m = await renderBadge()
    expect(rootEl(m.host, 'mol-status-badge').firstElementChild).toBeNull()
  })

  it('renders the icon wrapper for an icon a consumer projects after the first render, and drops it again', async () => {
    const m = await renderBadge({}, `@if (p['icon']) {<i slot="icon" data-icon></i>}Open`)
    const root = rootEl(m.host, 'mol-status-badge')
    expect(root.firstElementChild).toBeNull()
    await m.setProps({ icon: true })
    expect(root.firstElementChild?.tagName).toBe('SPAN')
    expect(root.firstElementChild?.contains(root.querySelector('[data-icon]'))).toBe(true)
    await m.setProps({ icon: false })
    expect(root.firstElementChild).toBeNull()
  })

  it('forwards className in both appearances', async () => {
    const ui = await renderBadge({ className: 'sb-cls' })
    expect(rootEl(ui.host, 'mol-status-badge').getAttribute('class')).toContain('sb-cls')
    const pill = await renderBadge({ appearance: 'uppercase-pill', className: 'sb-cls' })
    expect(rootEl(pill.host, 'mol-status-badge').getAttribute('class')).toContain('sb-cls')
  })

  it('re-renders when the appearance changes', async () => {
    const m = await renderBadge({ kind: 'info' })
    expect(rootEl(m.host, 'mol-status-badge').getAttribute('class')).not.toContain('cm-uppercase')
    await m.setProps({ appearance: 'uppercase-pill' })
    expect(rootEl(m.host, 'mol-status-badge').getAttribute('class')).toContain('cm-uppercase')
  })
})

describe('StatusPill', () => {
  it('renders its children', async () => {
    const m = await renderPill()
    expect(m.host.textContent).toContain('Pending')
  })

  it('renders the leading dot by default and omits it when dot={false}', async () => {
    const withDot = await renderPill({ kind: 'success' })
    expect(withDot.host.querySelector('[aria-hidden]')).not.toBeNull()
    const without = await renderPill({ dot: false })
    expect(without.host.querySelector('[aria-hidden]')).toBeNull()
  })

  it('forwards className', async () => {
    const m = await renderPill({ className: 'sp-cls' })
    expect(rootEl(m.host, 'mol-status-pill').getAttribute('class')).toContain('sp-cls')
  })
})
