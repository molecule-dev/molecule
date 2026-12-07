// @vitest-environment jsdom
/**
 * A ConfirmButton whose `onConfirm` rejects returns to idle so the user can
 * retry, and the rejection does not escape as an unhandled promise rejection
 * (the caller owns the error and shows its own message). A port of
 * `@molecule/app-ui-react/src/__tests__/confirm-button-rejection.test.tsx`
 * onto Angular's `ConfirmButton`, mounted through the zoneless bootstrap so
 * the host bindings (`data-state`, `disabled`) are the ones a consumer gets.
 *
 * @module
 */
// Register Angular's JIT compiler facade before any @Component class loads —
// evaluating the decorators otherwise throws "needs the JIT compiler".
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

import { provideDomPlacement } from '@molecule/app-angular'

vi.mock('@molecule/app-ui', async (importOriginal) => {
  // Only the resolvers the component CALLS may be functions; a class binding
  // rejects a function value, so every other token is the plain string.
  const CALLABLE = new Set(['button', 'spinner', 'cn'])
  const handler: ProxyHandler<Record<string, unknown>> = {
    get(_t, prop) {
      if (prop === 'cn') {
        return (...cls: unknown[]) =>
          cls
            .flat(Infinity)
            .filter((c) => typeof c === 'string' && c.length > 0)
            .join(' ')
      }
      if (typeof prop === 'string' && CALLABLE.has(prop)) return () => prop
      return String(prop)
    },
  }
  return {
    ...(await importOriginal<Record<string, unknown>>()),
    getClassMap: () => new Proxy({}, handler),
  }
})

vi.mock('@molecule/app-icons', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getIcon: vi.fn((name: string) => ({ name, viewBox: '0 0 24 24', paths: [] })),
}))

const { ConfirmButton } = await import('../components/confirm-button.component.js')

/** The caller's confirm callback, standing in for the app's delete action. */
type OnConfirm = () => Promise<void>
/** The caller's optional rejection handler. */
type OnError = (error: unknown) => void

/** The mounted confirm control. */
interface Mounted {
  /** The native `<button>` the component host is. */
  button: HTMLButtonElement
  /** Renders the state the last interaction set. */
  tick: () => void
}

let appRef: ApplicationRef | null = null
let hostSeq = 0

afterEach(() => {
  appRef?.destroy()
  appRef = null
  document.body.innerHTML = ''
})

/**
 * Renders a `button[mol-confirm-button]` with the caller's confirm callback,
 * optional error handler, and idle label, as a product screen would.
 *
 * @param onConfirm - The app-supplied confirm callback.
 * @param onError - Optional error handler when `onConfirm` rejects.
 * @returns The mounted control.
 */
async function mountConfirm(onConfirm: OnConfirm, onError?: OnError): Promise<Mounted> {
  const Host: Type<unknown> = Component({
    changeDetection: ChangeDetectionStrategy.Eager,
    selector: `div[data-test-host-${++hostSeq}]`,
    standalone: true,
    imports: [ConfirmButton],
    template: `<button mol-confirm-button [onConfirm]="onConfirm" [onError]="onError"
      ><span slot="label">Delete</span></button
    >`,
  })(
    class ConfirmButtonHostComponent {
      onConfirm = onConfirm
      onError = onError
    },
  )
  appRef = await createApplication({
    providers: [provideZonelessChangeDetection(), provideDomPlacement()],
  })
  const ref = createComponent(Host, { environmentInjector: appRef.injector })
  document.body.appendChild(ref.location.nativeElement as HTMLElement)
  appRef.attachView(ref.hostView)
  appRef.tick()
  const button = document.querySelector('button[mol-confirm-button]') as HTMLButtonElement
  return { button, tick: () => appRef?.tick() }
}

/**
 * Renders a `button[mol-confirm-button]` whose idle label is projected from a
 * consumer list, so inserting into the middle of that list exercises the slot's
 * placement.
 *
 * @returns The mounted control and a setter that runs one pass.
 */
async function mountConfirmList(): Promise<Mounted & { setXs: (xs: string[]) => void }> {
  const Host: Type<unknown> = Component({
    selector: 'div[data-test-list-host]',
    standalone: true,
    changeDetection: ChangeDetectionStrategy.Eager,
    imports: [ConfirmButton],
    template: `<button mol-confirm-button
      >@for (x of xs; track x) {<b slot="label">{{ x }}</b>}</button
    >`,
  })(
    class ConfirmButtonListHostComponent {
      xs: string[] = ['a', 'c']
    },
  )
  appRef = await createApplication({
    providers: [provideZonelessChangeDetection(), provideDomPlacement()],
  })
  const ref = createComponent(Host, { environmentInjector: appRef.injector })
  document.body.appendChild(ref.location.nativeElement as HTMLElement)
  appRef.attachView(ref.hostView)
  appRef.tick()
  const button = document.querySelector('button[mol-confirm-button]') as HTMLButtonElement
  return {
    button,
    tick: () => appRef?.tick(),
    setXs: (xs) => {
      ;(ref.instance as { xs: string[] }).xs = xs
      ref.changeDetectorRef.markForCheck()
    },
  }
}

/**
 * Lets pending microtasks and timers run.
 *
 * @param ms - Milliseconds to wait.
 * @returns A promise that resolves after the wait.
 */
const flush = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

describe('ConfirmButton label slot', () => {
  it('keeps a consumer list in order when an item is inserted in the middle of label', async () => {
    const view = await mountConfirmList()
    expect(view.button.textContent?.replace(/\s/g, '')).toBe('ac')
    view.setXs(['a', 'b', 'c'])
    expect(() => view.tick()).not.toThrow()
    expect(view.button.textContent?.replace(/\s/g, '')).toBe('abc')
    view.setXs(['a', 'c'])
    expect(() => view.tick()).not.toThrow()
    expect(view.button.textContent?.replace(/\s/g, '')).toBe('ac')
  })
})

describe('ConfirmButton with a rejecting onConfirm', () => {
  it('returns to idle and leaves no unhandled rejection', async () => {
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason)
    }
    process.on('unhandledRejection', onUnhandled)
    try {
      const onConfirm = vi.fn<OnConfirm>().mockRejectedValue(new Error('network down'))
      const view = await mountConfirm(onConfirm)
      view.button.click()
      view.tick()
      expect(view.button.getAttribute('data-state')).toBe('armed')
      view.button.click()
      view.tick()
      await flush(0)
      view.tick()
      // Node reports an unhandled rejection after the microtask queue drains.
      await flush(10)
      view.tick()
      expect(onConfirm).toHaveBeenCalledTimes(1)
      expect(view.button.getAttribute('data-state')).toBe('idle')
      expect(view.button.disabled).toBe(false)
      expect(unhandled).toEqual([])
      const alert = document.querySelector('[role="alert"]')
      expect(alert?.textContent).toBe('network down')
      expect(view.button.contains(alert)).toBe(false)
      expect(view.button.nextElementSibling).toBe(alert)
      // Re-arming clears the previous failure alert.
      view.button.click()
      view.tick()
      expect(view.button.getAttribute('data-state')).toBe('armed')
      expect(document.querySelector('[role="alert"]')).toBeNull()
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }
  })

  it('routes rejected confirmations to onError without rendering a duplicate inline alert', async () => {
    const err = new Error('Cannot delete while on loan')
    const onConfirm = vi.fn<OnConfirm>().mockRejectedValue(err)
    const onError = vi.fn<OnError>()
    const view = await mountConfirm(onConfirm, onError)
    view.button.click()
    view.tick()
    view.button.click()
    view.tick()
    await flush(0)
    view.tick()
    expect(onError).toHaveBeenCalledExactlyOnceWith(err)
    expect(document.querySelector('[role="alert"]')).toBeNull()
  })

  it('falls back to ui.form.submitError copy when rejecting without a message', async () => {
    const onConfirm = vi.fn<OnConfirm>().mockRejectedValue(new Error('   '))
    const view = await mountConfirm(onConfirm)
    view.button.click()
    view.tick()
    view.button.click()
    view.tick()
    await flush(0)
    view.tick()
    expect(document.querySelector('[role="alert"]')?.textContent).toBe(
      'Unable to submit. Please try again.',
    )
  })

  it('updates aria-label across armed and pending states when aria-label is provided', async () => {
    let resolveConfirm!: () => void
    const onConfirm = vi.fn<OnConfirm>(
      () =>
        new Promise<void>((resolve) => {
          resolveConfirm = resolve
        }),
    )
    const Host: Type<unknown> = Component({
      changeDetection: ChangeDetectionStrategy.Eager,
      selector: 'div[data-test-aria-host]',
      standalone: true,
      imports: [ConfirmButton],
      template: `<button
        mol-confirm-button
        label="Delete"
        confirmLabel="Confirm delete?"
        pendingLabel="Deleting…"
        aria-label="Delete Hello World"
        [onConfirm]="onConfirm"
      ></button>`,
    })(
      class ConfirmButtonAriaHostComponent {
        onConfirm = onConfirm
      },
    )
    appRef = await createApplication({
      providers: [provideZonelessChangeDetection(), provideDomPlacement()],
    })
    const ref = createComponent(Host, { environmentInjector: appRef.injector })
    document.body.appendChild(ref.location.nativeElement as HTMLElement)
    appRef.attachView(ref.hostView)
    appRef.tick()
    const button = document.querySelector('button[mol-confirm-button]') as HTMLButtonElement
    expect(button.getAttribute('aria-label')).toBe('Delete Hello World')

    button.click()
    appRef.tick()
    expect(button.getAttribute('data-state')).toBe('armed')
    expect(button.getAttribute('aria-label')).toBe('Confirm delete? — Delete Hello World')

    button.click()
    appRef.tick()
    expect(button.getAttribute('data-state')).toBe('pending')
    expect(button.getAttribute('aria-label')).toBe('Deleting… — Delete Hello World')

    resolveConfirm()
    await flush(0)
    appRef.tick()
    expect(button.getAttribute('data-state')).toBe('idle')
    expect(button.getAttribute('aria-label')).toBe('Delete Hello World')
  })
})
