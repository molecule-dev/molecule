// @vitest-environment jsdom
/**
 * Unit tests of `PresenceDot` and `AvatarWithPresence` — the port of
 * `@molecule/app-presence-indicator-react`'s own suite. The React suite renders
 * the components with a mocked ClassMap and asserts the markup; this port
 * mounts the same mocked tree through Angular's real renderer (the same
 * `createApplication` + JIT host approach the conformance kit's Angular
 * adapter uses) and asserts the same markup strings. Inline styles are set
 * through the CSSOM, so jsdom serializes them as `rgb(...)`/`0px` (the same
 * values React's runtime mount produces).
 *
 * @module
 */

import '@angular/compiler'
import {
  type ApplicationRef,
  ChangeDetectionStrategy,
  Component,
  createComponent,
  provideZonelessChangeDetection,
  type Type,
} from '@angular/core'
import { createApplication } from '@angular/platform-browser'
import { afterEach, describe, expect, it, vi } from 'vitest'

// A ClassMap proxy echoing each accessed member back as its token (e.g.
// `position`), so tests can assert which cm.* class was applied without a real
// bond — the same mock the React tests use.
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
        return (...args: unknown[]) =>
          args.length > 0 ? `${token}-${args.map(String).join('-')}` : token
      },
    }
    return new Proxy({}, handler)
  },
}))

const { AvatarWithPresence } = await import('../avatar-with-presence.component.js')
const { PresenceDot } = await import('../presence-dot.component.js')

/** A mounted spec host: its DOM and a teardown. */
interface Mounted {
  /** The host element whose children the component template produced. */
  readonly host: HTMLElement
  /** Destroys the app and removes the host. */
  destroy(): Promise<void>
}

const mounted: Mounted[] = []

/**
 * Mounts one component through a JIT host template, written exactly the way an
 * Angular app would write it.
 *
 * @param component - The component class under test.
 * @param template - The host template (the component element + projected content).
 * @param props - The props object the template reads as `p['name']`.
 * @returns The mounted host.
 */
async function render(
  component: Type<unknown>,
  template: string,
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
      /** The inputs the template binds. */
      p: Record<string, unknown> = props
    },
  )
  const appRef: ApplicationRef = await createApplication({
    providers: [provideZonelessChangeDetection()],
  })
  const ref = createComponent(Host, { environmentInjector: appRef.injector })
  const host = ref.location.nativeElement as HTMLElement
  document.body.appendChild(host)
  appRef.attachView(ref.hostView)
  appRef.tick()
  mounted.push({
    host,
    destroy: async () => {
      ref.destroy()
      host.remove()
      await appRef.destroy()
    },
  })
  return mounted[mounted.length - 1]!
}

/** Mounts a `PresenceDot` with the given inputs. */
const renderDot = (props: Record<string, unknown> = {}, projected = ''): Promise<Mounted> =>
  render(
    PresenceDot as Type<unknown>,
    `<span mol-presence-dot [status]="p['status']" [size]="p['size']" [position]="p['position']" [corner]="p['corner']" [ariaLabel]="p['ariaLabel']" [className]="p['className']">${projected}</span>`,
    props,
  )

/** Mounts an `AvatarWithPresence` with the given inputs and projected content. */
const renderAvatar = (props: Record<string, unknown> = {}, projected = ''): Promise<Mounted> =>
  render(
    AvatarWithPresence as Type<unknown>,
    `<span mol-avatar-with-presence [status]="p['status']" [corner]="p['corner']" [dotSize]="p['dotSize']" [className]="p['className']">${projected}</span>`,
    props,
  )

afterEach(async () => {
  for (const m of mounted.splice(0)) await m.destroy()
})

describe('PresenceDot', () => {
  it('renders children inside the presence dot and merges className on the root', async () => {
    const { host } = await renderDot(
      { status: 'online', className: 'dot-cls' },
      '<em>Available</em>',
    )
    const root = host.querySelector('[role="status"]')
    expect(root?.classList.contains('progressColor-success')).toBe(true)
    expect(root?.classList.contains('dot-cls')).toBe(true)
    expect(root?.firstElementChild?.outerHTML).toBe('<em>Available</em>')
  })

  it('renders role="status" with a default presence aria-label', async () => {
    const markup = (await renderDot({ status: 'online' })).host.innerHTML
    expect(markup).toContain('role="status"')
    expect(markup).toContain('aria-label="Presence: online"')
  })

  it('honours a custom ariaLabel', async () => {
    const markup = (await renderDot({ status: 'away', ariaLabel: 'User is away' })).host.innerHTML
    expect(markup).toContain('aria-label="User is away"')
  })

  it('colors the dot by status through theme tone classes, never a hardcoded hex', async () => {
    const online = (await renderDot({ status: 'online' })).host.innerHTML
    expect(online).toContain('progressColor-success')
    expect((await renderDot({ status: 'away' })).host.innerHTML).toContain('progressColor-warning')
    expect((await renderDot({ status: 'busy' })).host.innerHTML).toContain('progressColor-error')
    expect((await renderDot({ status: 'offline' })).host.innerHTML).toContain('bgBorder')
    expect(online).not.toMatch(/#[0-9a-fA-F]{3,8}\b/)
    expect(online).not.toContain('background:')
  })

  it('positions absolutely at the given corner when position="overlay"', async () => {
    const markup = (await renderDot({ status: 'online', position: 'overlay', corner: 'top-left' }))
      .host.innerHTML
    expect(markup).toContain('position: absolute')
    expect(markup).toContain('top: 0px')
    expect(markup).toContain('left: 0px')
  })

  it('stays inline (no absolute positioning) by default', async () => {
    const markup = (await renderDot({ status: 'online' })).host.innerHTML
    expect(markup).not.toContain('position: absolute')
  })

  it('forwards className', async () => {
    const markup = (await renderDot({ status: 'online', className: 'dot-cls' })).host.innerHTML
    expect(markup).toContain('dot-cls')
  })
})

describe('AvatarWithPresence', () => {
  it('renders its children', async () => {
    const markup = (await renderAvatar({}, '<img data-avatar />')).host.innerHTML
    expect(markup).toContain('data-avatar')
  })

  it('overlays a presence dot when status is given and omits it otherwise', async () => {
    const withStatus = await renderAvatar({ status: 'online' }, 'x')
    expect(withStatus.host.innerHTML).toContain('role="status"')
    const without = await renderAvatar({}, 'x')
    expect(without.host.innerHTML).not.toContain('role="status"')
  })

  it('forwards className', async () => {
    const markup = (await renderAvatar({ className: 'awp-cls' }, 'x')).host.innerHTML
    expect(markup).toContain('awp-cls')
  })
})
