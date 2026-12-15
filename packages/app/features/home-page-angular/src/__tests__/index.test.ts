// @vitest-environment jsdom
/**
 * Unit tests for the Angular `Home` — a port of
 * `@molecule/app-home-page-react/src/__tests__/index.test.ts`:
 * the same test name and the same assertions (an Angular component class,
 * like a React component function, is a function named after the
 * component).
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
  signal,
  type Type,
} from '@angular/core'
import { createApplication } from '@angular/platform-browser'
import { afterEach, describe, expect, it, vi } from 'vitest'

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

vi.mock('@molecule/app-angular', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useTranslation: () => ({ t: (key: string) => key }),
  useAuth: () => ({ user: signal({ name: 'Ada' }) }),
}))

const { Home } = await import('../index.js')

const cleanups: Array<() => void> = []

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
})

/**
 * Mounts {@link Home} inside an Angular host template and returns its HTML.
 *
 * @param props - Bound inputs.
 * @param children - Projected content.
 * @returns The rendered markup.
 */
async function render(props: Record<string, unknown> = {}, children = ''): Promise<string> {
  const Host = Component({
    selector: 'mol-spec-host',
    standalone: true,
    imports: [Home as Type<unknown>],
    changeDetection: ChangeDetectionStrategy.Eager,
    template: `<div mol-home-page [className]="p['className']">${children}</div>`,
  })(
    class SpecHost {
      /** Bound inputs. */
      p: Record<string, unknown> = props
    },
  )
  const appRef: ApplicationRef = await createApplication({
    providers: [provideZonelessChangeDetection()],
  })
  const ref: ComponentRef<{ p: Record<string, unknown> }> = createComponent(Host, {
    environmentInjector: appRef.injector,
  })
  const host = ref.location.nativeElement as HTMLElement
  document.body.appendChild(host)
  appRef.attachView(ref.hostView)
  appRef.tick()
  cleanups.push(() => {
    appRef.destroy()
    host.remove()
  })
  return host.innerHTML
}

describe('@molecule/app-home-page-angular', () => {
  it('exports a Home component', () => {
    expect(typeof Home).toBe('function')
    expect(Home.name).toBe('Home')
  })

  it('merges className onto the root container', async () => {
    const markup = await render({ className: 'home-custom' })
    expect(markup).toContain('home-custom')
  })

  it('renders children inside the home page', async () => {
    const markup = await render({}, '<span data-child>Extra</span>')
    expect(markup).toContain('data-child=""')
    expect(markup).toContain('Extra')
  })
})
