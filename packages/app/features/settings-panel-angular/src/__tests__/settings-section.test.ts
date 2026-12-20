// @vitest-environment jsdom

import '@angular/compiler'
import {
  type ApplicationRef,
  ChangeDetectionStrategy,
  Component,
  createComponent,
  provideZonelessChangeDetection,
  signal,
  type Type,
} from '@angular/core'
import { createApplication } from '@angular/platform-browser'
import { fireEvent, screen } from '@testing-library/dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { provideDomPlacement } from '@molecule/app-angular'
import { type IconSet, setIconSet } from '@molecule/app-icons'
import { setClassMap, type UIClassMap } from '@molecule/app-ui'

import { SettingsSection } from '../settings-section.component.js'

/**
 * Build a stub UIClassMap that emits readable class tokens for card & toggle assertions.
 *
 * @returns A stub UIClassMap.
 */
function buildStubClassMap(): UIClassMap {
  const stringTokens: Record<string, string> = {
    sectionHeading: 'section-heading',
    textMuted: 'text-muted',
    flex1: 'token-flex-grow',
    shrink0: 'token-no-shrink',
    cursorPointer: 'token-pointer',
  }
  const handler: ProxyHandler<Record<string, unknown>> = {
    get(_target, prop): unknown {
      if (prop === 'cn') {
        return (...classes: unknown[]) =>
          classes.filter((c) => typeof c === 'string' && c.length > 0).join(' ')
      }
      if (prop === 'when') {
        return () => new Proxy({}, { get: () => () => 'when-token' })
      }
      const key = String(prop)
      if (key in stringTokens) return stringTokens[key]
      return (...args: unknown[]) => `${key}(${args.map((a) => JSON.stringify(a)).join(',')})`
    },
  }
  return new Proxy({}, handler) as unknown as UIClassMap
}

const stubIconSet = new Proxy({} as IconSet, {
  get: () => ({ paths: [{ d: 'M6 9l6 6 6-6' }], viewBox: '0 0 24 24' }),
})

const destroys: Array<() => void> = []
let hostCounter = 0

async function mountHost<T extends object>(
  template: string,
  hostClass: new () => T,
): Promise<{ instance: T; tick: () => void }> {
  const Host = Component({
    selector: `mol-settings-section-spec-${hostCounter++}`,
    standalone: true,
    changeDetection: ChangeDetectionStrategy.Eager,
    imports: [SettingsSection],
    template,
  })(hostClass) as Type<T>
  const appRef: ApplicationRef = await createApplication({
    providers: [provideZonelessChangeDetection(), provideDomPlacement()],
  })
  const ref = createComponent(Host, { environmentInjector: appRef.injector })
  const container = document.createElement('div')
  document.body.appendChild(container)
  container.appendChild(ref.location.nativeElement as HTMLElement)
  appRef.attachView(ref.hostView)
  appRef.tick()
  destroys.push(() => {
    appRef.destroy()
    container.remove()
  })
  return {
    instance: ref.instance,
    tick: () => {
      ref.changeDetectorRef.markForCheck()
      appRef.tick()
    },
  }
}

beforeEach(() => {
  setClassMap(buildStubClassMap())
  setIconSet(stubIconSet)
})

afterEach(() => {
  for (const destroy of destroys.splice(0)) destroy()
  document.body.innerHTML = ''
  vi.clearAllMocks()
})

describe('<SettingsSection>', () => {
  it('renders bordered rounded card framing by default and omits it for variant="plain"', async () => {
    const { instance, tick } = await mountHost(
      `<section mol-settings-section title="Devices" dataMolId="devices" [variant]="variant()">
        <p>Device list</p>
      </section>`,
      class VariantHost {
        variant = signal<'card' | 'plain'>('card')
      },
    )

    const section = document.querySelector('[data-mol-id="devices"]')
    expect(section?.className).toContain('borderWidth(1)')
    expect(section?.className).toContain('borderColor("border")')
    expect(section?.className).toContain('cornerRadius("xl")')
    expect(section?.className).toContain('sp("p",4)')

    instance.variant.set('plain')
    tick()

    expect(section?.className).not.toContain('borderWidth(1)')
    expect(section?.className).not.toContain('cornerRadius("xl")')
  })

  it('toggles collapsed content and shows summary when collapsed (uncontrolled)', async () => {
    const onOpenChange = vi.fn()
    const { tick } = await mountHost(
      `<section
        mol-settings-section
        title="Devices"
        dataMolId="devices"
        collapsible
        [defaultOpen]="false"
        [onOpenChange]="onOpenChange"
        summary="2 devices"
      >
        <p>Device list body</p>
      </section>`,
      class UncontrolledHost {
        onOpenChange = onOpenChange
      },
    )

    const toggle = screen.getByRole('button', { name: 'Devices' })
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    expect(screen.getByText('2 devices')).toBeTruthy()
    const region = document.getElementById(toggle.getAttribute('aria-controls')!)
    expect(region?.style.display).toBe('none')

    fireEvent.click(toggle)
    tick()
    expect(onOpenChange).toHaveBeenCalledWith(true)
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    expect(screen.queryByText('2 devices')).toBeNull()
    expect(region?.style.display).toBe('')
  })

  it('respects controlled open state and calls onOpenChange when toggled', async () => {
    const onOpenChange = vi.fn()
    const { instance, tick } = await mountHost(
      `<section
        mol-settings-section
        title="Account"
        dataMolId="account"
        collapsible
        [open]="open()"
        [onOpenChange]="onOpenChange"
        summary="Jane Doe"
      >
        <p>Account fields</p>
      </section>`,
      class ControlledHost {
        open = signal(false)
        onOpenChange = onOpenChange
      },
    )

    const toggle = screen.getByRole('button', { name: 'Account' })
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    expect(screen.getByText('Jane Doe')).toBeTruthy()

    fireEvent.click(toggle)
    tick()
    expect(onOpenChange).toHaveBeenCalledWith(true)
    // Controlled open stays false until parent updates prop.
    expect(toggle.getAttribute('aria-expanded')).toBe('false')

    instance.open.set(true)
    tick()
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    expect(screen.queryByText('Jane Doe')).toBeNull()
  })
})
