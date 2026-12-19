// @vitest-environment jsdom
/**
 * Unit tests of `PlanUpdated` — the port of
 * `@molecule/app-plan-updated-page-react`'s own behaviour suite. The React
 * suite renders the component with mocked UI dependencies and asserts the
 * markup; this port mounts the same mocked tree through Angular's real
 * renderer (the same `createApplication` + JIT host approach the conformance
 * kit's Angular adapter uses) and asserts the same markup.
 *
 * @module
 */

import '@angular/compiler'
import {
  type ApplicationRef,
  ChangeDetectionStrategy,
  Component,
  type ComponentRef,
  computed,
  createComponent,
  provideZonelessChangeDetection,
  signal,
  type Type,
} from '@angular/core'
import { createApplication } from '@angular/platform-browser'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { provideDomPlacement } from '@molecule/app-angular'

const { mockUseAuth, mockUseVerifyPaymentReturn } = vi.hoisted(() => ({
  mockUseAuth: vi.fn(),
  mockUseVerifyPaymentReturn: vi.fn(),
}))

// A ClassMap proxy echoing each accessed member back as its token (e.g.
// `page`), so tests can assert which cm.* class was applied without a real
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
        return (..._args: unknown[]) => token
      },
    }
    return new Proxy({}, handler)
  },
}))

// The binding hooks the React tests mock, in Angular's shape (signals for the
// value fields), plus the router `Link` directive's observable part: the href.
vi.mock('@molecule/app-angular', async (importOriginal) => {
  const { Directive } = await import('@angular/core')
  return {
    ...(await importOriginal<Record<string, unknown>>()),
    useAuth: mockUseAuth,
    useTranslation: () => ({
      t: (key: string, _values?: unknown, opts?: { defaultValue?: string }) =>
        opts?.defaultValue ?? key,
    }),
    useVerifyPaymentReturn: mockUseVerifyPaymentReturn,
    Link: Directive({
      selector: 'a[molLink]',
      standalone: true,
      inputs: ['molLink', 'replace', 'state'],
      host: { '[attr.href]': 'molLink' },
    })(
      class MockLink {
        /** The destination. */
        molLink = ''
        /** Replace the current entry. */
        replace?: boolean
        /** State for the new entry. */
        state?: unknown
      },
    ),
  }
})

// The UI markers the React tests mock: one attribute-selector component per
// element the page uses, so the host element IS React's element.
vi.mock('@molecule/app-ui-angular', async (importOriginal) => {
  const { Component } = await import('@angular/core')
  return {
    ...(await importOriginal<Record<string, unknown>>()),
    Button: Component({
      changeDetection: ChangeDetectionStrategy.Eager,
      selector: 'button[mol-button]',
      standalone: true,
      inputs: ['variant', 'color', 'size', 'loading', 'loadingText', 'fullWidth', 'className'],
      template: `<ng-content></ng-content>`,
    })(class MockButton {}),
    Flex: Component({
      changeDetection: ChangeDetectionStrategy.Eager,
      selector: 'div[mol-flex]',
      standalone: true,
      inputs: ['direction', 'justify', 'align', 'wrap', 'gap', 'className'],
      template: `<ng-content></ng-content>`,
    })(class MockFlex {}),
    Icon: Component({
      changeDetection: ChangeDetectionStrategy.Eager,
      selector: 'svg[mol-icon-root]',
      standalone: true,
      inputs: ['name', 'size', 'className', 'ariaHidden: aria-hidden'],
      host: { 'data-icon': '' },
      template: '',
    })(class MockIcon {}),
    Spinner: Component({
      changeDetection: ChangeDetectionStrategy.Eager,
      selector: 'div[mol-spinner]',
      standalone: true,
      inputs: ['size', 'color', 'label', 'className'],
      host: { 'data-spinner': '' },
      template: '',
    })(class MockSpinner {}),
  }
})

const { PlanUpdated } = await import('../plan-updated.component.js')

/** A mounted spec host: its DOM, a props setter, a tick, and a teardown. */
interface Mounted {
  /** The host element whose children the component template produced. */
  readonly host: HTMLElement
  /** Merges props over the current ones and flushes change detection. */
  setProps(next: Record<string, unknown>): Promise<void>
  /** Runs one change-detection pass. */
  tick(): void
  /** Destroys the app and removes the host. */
  destroy(): Promise<void>
}

/** The host template: the component element with every prop bound. */
const TEMPLATE = `<mol-plan-updated [messageKey]="p['messageKey']" [messageDefault]="p['messageDefault']" [thankYouKey]="p['thankYouKey']" [thankYouDefault]="p['thankYouDefault']" [actionKey]="p['actionKey']" [actionDefault]="p['actionDefault']" [actionHref]="p['actionHref']" [receiptHref]="p['receiptHref']" [provider]="p['provider']" [verify]="p['verify']" [requireVerified]="p['requireVerified']" [unverifiedMessageKey]="p['unverifiedMessageKey']" [unverifiedMessageDefault]="p['unverifiedMessageDefault']" [unverifiedSubheadingKey]="p['unverifiedSubheadingKey']" [unverifiedSubheadingDefault]="p['unverifiedSubheadingDefault']" [unverifiedActionKey]="p['unverifiedActionKey']" [unverifiedActionDefault]="p['unverifiedActionDefault']" [unverifiedActionHref]="p['unverifiedActionHref']"></mol-plan-updated>`

/**
 * Mounts the component through a JIT host template, written the way an Angular
 * app would write it.
 *
 * @param props - The props the template binds.
 * @param template - The host template (defaults to the full-props template).
 * @returns The mounted host.
 */
async function mount(props: Record<string, unknown> = {}, template = TEMPLATE): Promise<Mounted> {
  const Host = Component({
    selector: 'mol-spec-host',
    standalone: true,
    imports: [PlanUpdated as Type<unknown>],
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
    tick: () => appRef.tick(),
    destroy: async () => {
      appRef.destroy()
      host.remove()
    },
  }
}

const mounted: Mounted[] = []

afterEach(async () => {
  for (const m of mounted.splice(0)) await m.destroy()
})

describe('PlanUpdated', () => {
  beforeEach(() => {
    mockUseAuth.mockReturnValue({ state: computed(() => ({ initialized: true })) })
    mockUseVerifyPaymentReturn.mockReturnValue({
      status: signal('idle'),
      isReturn: computed(() => false),
      provider: computed(() => null),
      transactionId: computed(() => null),
      error: signal(null),
      retry: vi.fn(),
    })
  })

  it('renders the confirmation on a normal visit', async () => {
    const m = await mount()
    mounted.push(m)
    expect(m.host.innerHTML).toContain('data-mol-id="plan-updated-page"')
    expect(m.host.innerHTML).toContain('Thank you!')
  })

  it('renders children and merges className on the page root', async () => {
    const status = signal('verifying')
    mockUseVerifyPaymentReturn.mockReturnValueOnce({ status, retry: vi.fn() })
    const m = await mount(
      { className: 'extra-class' },
      `<mol-plan-updated [className]="p['className']"><span>More details</span></mol-plan-updated>`,
    )
    mounted.push(m)
    expect(
      m.host.querySelector('[data-spinner]')?.parentElement?.lastElementChild?.textContent,
    ).toBe('More details')

    status.set('failed')
    m.tick()
    const failedSection = m.host.querySelector('section')
    expect(failedSection?.querySelector('[data-mol-id="plan-updated-retry"]')).toBeInstanceOf(
      HTMLButtonElement,
    )
    expect(failedSection?.lastElementChild?.textContent).toBe('More details')

    status.set('idle')
    m.tick()
    const confirmationSection = m.host.querySelector('section')
    expect(confirmationSection?.classList.contains('maxW')).toBe(true)
    expect(confirmationSection?.classList.contains('extra-class')).toBe(true)
    expect(confirmationSection?.textContent).toContain('View receipt')
    expect(confirmationSection?.lastElementChild?.textContent).toBe('More details')
  })

  // Until the purchase is confirmed server-side the plan is NOT granted, so a
  // thank-you at this point would be a lie.
  it('shows the spinner while the purchase is being confirmed', async () => {
    mockUseVerifyPaymentReturn.mockReturnValue({
      status: signal('verifying'),
      isReturn: computed(() => true),
      provider: computed(() => 'stripe'),
      transactionId: computed(() => 'cs_live_1'),
      error: signal(null),
      retry: vi.fn(),
    })
    const m = await mount()
    mounted.push(m)
    expect(m.host.innerHTML).toContain('data-spinner')
    expect(m.host.innerHTML).not.toContain('Thank you!')
  })

  it('offers a retry when confirmation fails', async () => {
    mockUseVerifyPaymentReturn.mockReturnValue({
      status: signal('failed'),
      isReturn: computed(() => true),
      provider: computed(() => 'stripe'),
      transactionId: computed(() => 'cs_live_1'),
      error: signal(new Error('502')),
      retry: vi.fn(),
    })
    const m = await mount()
    mounted.push(m)
    expect(m.host.innerHTML).toContain('data-mol-id="plan-updated-retry"')
    expect(m.host.innerHTML).not.toContain('Thank you!')
  })

  it('skips verification when the app opts out', async () => {
    const m = await mount({ verify: false })
    mounted.push(m)
    expect(mockUseVerifyPaymentReturn).toHaveBeenCalledWith(
      expect.objectContaining({ enabled: false }),
    )
  })

  it('leaves the receipt link out when the app has no billing page', async () => {
    const linked = await mount()
    mounted.push(linked)
    expect(linked.host.innerHTML).toContain('View receipt')
    const m = await mount({ receiptHref: null })
    mounted.push(m)
    expect(m.host.innerHTML).not.toContain('View receipt')
    expect(m.host.innerHTML).toContain('Thank you!')
  })

  it("renders React's elements with no host or capture element of its own", async () => {
    // A writable state the page's waiting branch reads, so the root can switch
    // from the confirmation section to the spinner in the same mount.
    const authState = signal({ initialized: true })
    mockUseAuth.mockReturnValue({ state: authState })
    const m = await mount({}, `<i>a</i><mol-plan-updated></mol-plan-updated><i>b</i>`)
    mounted.push(m)
    const children = (): string[] =>
      Array.from(m.host.children).map((child) => child.tagName.toLowerCase())
    expect(children()).toEqual(['i', 'section', 'i'])
    // The session finishing hydration swaps React's spinner root in, in place.
    authState.set({ initialized: false })
    m.tick()
    expect(children()).toEqual(['i', 'div', 'i'])
  })

  it('shows the unverified state on direct visits when requireVerified is true', async () => {
    const m = await mount({ requireVerified: true, receiptHref: '/settings' })
    mounted.push(m)
    expect(m.host.innerHTML).toContain('data-mol-id="plan-updated-unverified"')
    expect(m.host.innerHTML).toContain('No payment to confirm.')
    expect(m.host.innerHTML).toContain('href="/settings"')
    expect(m.host.innerHTML).not.toContain('Thank you!')
  })

  it('supports customizable unverified copy and action href', async () => {
    const m = await mount({
      requireVerified: true,
      unverifiedMessageDefault: 'Nothing pending',
      unverifiedSubheadingDefault: 'Check billing settings.',
      unverifiedActionDefault: 'Open billing',
      unverifiedActionHref: '/account/billing',
    })
    mounted.push(m)
    expect(m.host.innerHTML).toContain('Nothing pending')
    expect(m.host.innerHTML).toContain('Check billing settings.')
    expect(m.host.innerHTML).toContain('Open billing')
    expect(m.host.innerHTML).toContain('href="/account/billing"')
  })

  it('shows the spinner before verification starts on a return URL (no 1-frame flash)', async () => {
    mockUseAuth.mockReturnValue({
      state: computed(() => ({ initialized: true, user: { id: 'u1' } })),
    })
    mockUseVerifyPaymentReturn.mockReturnValue({
      status: signal('idle'),
      isReturn: computed(() => true),
      provider: computed(() => 'stripe'),
      transactionId: computed(() => 'cs_live_1'),
      error: signal(null),
      retry: vi.fn(),
    })
    const m = await mount({ requireVerified: true })
    mounted.push(m)
    expect(m.host.innerHTML).toContain('data-spinner')
    expect(m.host.innerHTML).not.toContain('No payment to confirm.')
    expect(m.host.innerHTML).not.toContain('Thank you!')
  })

  it('renders confirmation once verified even after cleanUrl strips query params', async () => {
    mockUseVerifyPaymentReturn.mockReturnValue({
      status: signal('verified'),
      isReturn: computed(() => false),
      provider: computed(() => 'stripe'),
      transactionId: computed(() => null),
      error: signal(null),
      retry: vi.fn(),
    })
    const m = await mount({ requireVerified: true })
    mounted.push(m)
    expect(m.host.innerHTML).toContain('data-mol-id="plan-updated-page"')
    expect(m.host.innerHTML).toContain('Thank you!')
  })
})
