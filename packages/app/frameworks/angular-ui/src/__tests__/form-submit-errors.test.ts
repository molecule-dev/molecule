// @vitest-environment jsdom
/**
 * Form submission error defaults — a port of
 * `@molecule/app-ui-react/src/__tests__/form-submit-errors.test.tsx`: a
 * rejected async submission renders an accessible server-error list without
 * any app-owned adapter, the fieldset is disabled while a submission is in
 * flight, native action/method forms keep native submission, a controlled
 * `submitError` takes over the internal failure (and an explicit `undefined`
 * clears it), and a real HTTP client 400 body renders as field errors.
 *
 * Angular forces the translation: the form element IS the component host
 * (`form[mol-form]`), the handlers are inputs, a submission is a real DOM
 * `submit` event, and the form state hook is `useForm` from
 * `@molecule/app-angular`. Change detection is explicit, so each settlement
 * runs a pass.
 *
 * @module
 */
// Register Angular's JIT compiler facade before any @Component class loads —
// evaluating the decorators otherwise throws "needs the JIT compiler".
import '@angular/compiler'
import {
  ChangeDetectionStrategy,
  ChangeDetectorRef,
  Component,
  provideZonelessChangeDetection,
  type Type,
} from '@angular/core'
import { type ComponentFixture, TestBed } from '@angular/core/testing'
import { By, platformBrowser } from '@angular/platform-browser'
import { BrowserTestingModule } from '@angular/platform-browser/testing'
import { fireEvent, within } from '@testing-library/dom'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import { provideDomPlacement, useForm } from '@molecule/app-angular'
import { createFetchClient } from '@molecule/app-http'
import type { FormProps } from '@molecule/app-ui'

vi.mock('@molecule/app-ui', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getClassMap: () => {
    // Only `cn` is CALLED; the class tokens are plain strings — what Angular's
    // class binding requires.
    const CALLABLE = new Set(['cn'])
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
    return new Proxy({}, handler)
  },
}))

const { Form } = await import('../components/form.component.js')

/** A form whose async `onFormSubmit` a test drives. */
const AsyncSaveHost = Component({
  changeDetection: ChangeDetectionStrategy.Eager,
  selector: 'mol-spec-async-save-form',
  standalone: true,
  imports: [Form],
  template: `<form mol-form [onFormSubmit]="save">
    <input name="name" value="Luke" />
    <button>Save</button>
  </form>`,
})(
  class AsyncSaveHostComponent {
    /** The submission handler (React's `onFormSubmit`). */
    save: (data: Record<string, unknown>) => void | Promise<void> = () => {}
  },
)

/** A form driven by the real `useForm` submit runner, with no app-owned catch. */
const HandlerSwapHost = Component({
  changeDetection: ChangeDetectionStrategy.Eager,
  selector: 'mol-spec-handler-swap-form',
  standalone: true,
  imports: [Form],
  template: `<form mol-form [onSubmit]="handlers.onSubmit" [onFormSubmit]="handlers.onFormSubmit">
    <input name="name" value="Luke" />
  </form>`,
})(
  class HandlerSwapHostComponent {
    /** The submit handlers bound to the form; a test swaps them for new ones. */
    handlers: Pick<FormProps, 'onSubmit' | 'onFormSubmit'> = {}
  },
)

const RealFormHost = Component({
  changeDetection: ChangeDetectionStrategy.Eager,
  selector: 'mol-spec-real-form',
  standalone: true,
  imports: [Form],
  template: `<form mol-form [onSubmit]="submit">
    <input name="bio" value="Draft bio" />
    <button>Save profile</button>
  </form>`,
})(
  class RealFormHostComponent {
    private readonly form = useForm({ defaultValues: { bio: 'Draft bio' } })

    /** The real runner a `useForm` consumer binds. */
    readonly submit = this.form.handleSubmit(async () => {
      throw new Error('Save rejected')
    })
  },
)

/** A pending submission the test settles itself. */
const PendingHost = Component({
  changeDetection: ChangeDetectionStrategy.Eager,
  selector: 'mol-spec-pending-form',
  standalone: true,
  imports: [Form],
  template: `<form mol-form [onFormSubmit]="save">
    <button>Save</button>
  </form>`,
})(
  class PendingHostComponent {
    /** The submission handler. */
    save: (data: Record<string, unknown>) => void | Promise<void> = () => {}
  },
)

/** A native action/method form: submission stays native. */
const NativeHost = Component({
  changeDetection: ChangeDetectionStrategy.Eager,
  selector: 'mol-spec-native-form',
  standalone: true,
  imports: [Form],
  template: `<form mol-form action="/search" method="get">
    <input name="q" />
  </form>`,
})(class NativeHostComponent {})

/** A form whose data handler rejects while its native handler also throws. */
const BothHandlersHost = Component({
  changeDetection: ChangeDetectionStrategy.Eager,
  selector: 'mol-spec-both-handlers-form',
  standalone: true,
  imports: [Form],
  template: `<form mol-form [onFormSubmit]="save" [onSubmit]="native">
    <button>Save</button>
  </form>`,
})(
  class BothHandlersHostComponent {
    /** The async data handler. */
    save = async (): Promise<void> => {
      throw new Error('Data rejected')
    }

    /** The native handler. */
    native = (): void => {
      throw new Error('Native rejected')
    }
  },
)

/** A form saving through a real HTTP client. */
const HttpHost = Component({
  changeDetection: ChangeDetectionStrategy.Eager,
  selector: 'mol-spec-http-form',
  standalone: true,
  imports: [Form],
  template: `<form mol-form [onFormSubmit]="save">
    <input name="email" value="reader@example.test" />
    <button>Register</button>
  </form>`,
})(
  class HttpHostComponent {
    /** The submission handler. */
    save: (data: Record<string, unknown>) => void | Promise<void> = () => {}
  },
)

/** A form whose field names repeat and include `__proto__`. */
const RepeatedNamesHost = Component({
  changeDetection: ChangeDetectionStrategy.Eager,
  selector: 'mol-spec-repeated-names-form',
  standalone: true,
  imports: [Form],
  template: `<form mol-form [onFormSubmit]="save">
    <input name="repeated" value="first" />
    <input name="__proto__" value="ordinary input" />
    <input name="repeated" value="last" />
  </form>`,
})(
  class RepeatedNamesHostComponent {
    /** The submission handler (React's `onFormSubmit`). */
    save: (data: Record<string, unknown>) => void | Promise<void> = () => {}
  },
)

/** A JS-validated form with multiple submitters alongside a native form. */
const JsValidatedAndNativeHost = Component({
  changeDetection: ChangeDetectionStrategy.Eager,
  selector: 'mol-spec-js-validated-and-native-forms',
  standalone: true,
  imports: [Form],
  template: `<div>
    <form mol-form [noValidate]="true" testId="js-form" [onFormSubmit]="save">
      <input name="title" required value="" />
      <button type="submit" name="intent" value="draft">Save draft</button>
      <button type="submit" name="intent" value="publish">Publish</button>
    </form>
    <form mol-form action="/catalog/search" method="get" testId="native-form">
      <input name="q" required value="wrench" />
      <button type="submit">Search</button>
    </form>
  </div>`,
})(
  class JsValidatedAndNativeHostComponent {
    /** The submission handler (React's `onFormSubmit`). */
    save: NonNullable<FormProps['onFormSubmit']> = () => {}
  },
)

/** The rendered form element. */
const formOf = (fixture: ComponentFixture<unknown>): HTMLFormElement =>
  fixture.nativeElement.querySelector('form') as HTMLFormElement

/** The rendered fieldset. */
const fieldsetOf = (fixture: ComponentFixture<unknown>): HTMLFieldSetElement =>
  fixture.nativeElement.querySelector('fieldset') as HTMLFieldSetElement

/** The alert list's text, or null when no error list renders. */
const alertText = (): string | null => document.querySelector('[role="alert"]')?.textContent ?? null

/**
 * Mounts a spec host, arranging its fields first.
 *
 * @param host - The host component to mount.
 * @param configure - Applies the test's props before the first pass.
 * @returns The fixture.
 */
function render<T>(host: Type<T>, configure?: (instance: T) => void): ComponentFixture<T> {
  TestBed.configureTestingModule({
    imports: [host],
    providers: [provideZonelessChangeDetection(), provideDomPlacement()],
  })
  const fixture = TestBed.createComponent(host)
  if (configure) configure(fixture.componentInstance)
  fixture.detectChanges()
  return fixture
}

beforeAll(() => {
  TestBed.initTestEnvironment(BrowserTestingModule, platformBrowser())
})

afterAll(() => {
  TestBed.resetTestEnvironment()
})

afterEach(() => {
  TestBed.resetTestingModule()
  vi.unstubAllGlobals()
  document.body.innerHTML = ''
})

describe('Form submission error defaults', () => {
  it('warns when flattening duplicates and preserves arbitrary field names as own keys', async () => {
    const diagnostic = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const save = vi.fn<(data: Record<string, unknown>) => void | Promise<void>>()
    try {
      const fixture = render(RepeatedNamesHost, (instance) => {
        instance.save = save
      })
      fireEvent.submit(formOf(fixture))
      expect(save).toHaveBeenCalledExactlyOnceWith({
        ['__proto__']: 'ordinary input',
        repeated: 'last',
      })
      const values = save.mock.calls[0]?.[0]
      if (!values) throw new TypeError('expected the submitted values')
      expect(Object.hasOwn(values, '__proto__')).toBe(true)
      expect(Object.getPrototypeOf(values)).toBe(Object.prototype)
      expect(diagnostic).toHaveBeenCalledTimes(1)
      expect(diagnostic).toHaveBeenCalledWith(expect.stringContaining('repeated field names'))
      // Let the submission settle before the form is torn down.
      await fixture.whenStable()
    } finally {
      diagnostic.mockRestore()
    }
  })

  it('catches an async onFormSubmit failure, renders it, and allows a successful retry', async () => {
    const save = vi
      .fn<(data: Record<string, unknown>) => void | Promise<void>>()
      .mockRejectedValueOnce({ data: { errors: { name: ['is unavailable'] } } })
      .mockResolvedValueOnce(undefined)
    const fixture = render(AsyncSaveHost, (instance) => {
      instance.save = save
    })
    fireEvent.submit(formOf(fixture))
    await vi.waitFor(() => {
      fixture.detectChanges()
      expect(alertText()).not.toBeNull()
    })
    expect(alertText()).toBe('name is unavailable')
    expect(save).toHaveBeenCalledWith({ name: 'Luke' })
    expect(fieldsetOf(fixture).disabled).toBe(false)
    fireEvent.submit(formOf(fixture))
    await vi.waitFor(() => {
      fixture.detectChanges()
      expect(alertText()).toBeNull()
    })
    expect(save).toHaveBeenCalledTimes(2)
  })

  it('calls the submit handlers the parent passed most recently', async () => {
    const first = { onSubmit: vi.fn(), onFormSubmit: vi.fn() }
    const second = { onSubmit: vi.fn(), onFormSubmit: vi.fn() }
    const fixture = render(HandlerSwapHost, (instance) => {
      instance.handlers = first
    })
    fixture.componentInstance.handlers = second
    // The host component is OnPush (Angular 22's default): a new handler is a new input once its view is marked.
    fixture.componentRef.injector.get(ChangeDetectorRef).markForCheck()
    fixture.detectChanges()
    fireEvent.submit(formOf(fixture))
    await fixture.whenStable()
    expect(first.onSubmit).not.toHaveBeenCalled()
    expect(first.onFormSubmit).not.toHaveBeenCalled()
    expect(second.onSubmit).toHaveBeenCalledTimes(1)
    expect(second.onFormSubmit).toHaveBeenCalledWith({ name: 'Luke' })
  })

  it('uses the real useForm submit handler without an app-owned error catch', async () => {
    const fixture = render(RealFormHost)
    fireEvent.submit(formOf(fixture))
    await vi.waitFor(() => {
      fixture.detectChanges()
      expect(alertText()).toBe('Save rejected')
    })
    expect((within(document.body).getByRole('textbox') as HTMLInputElement).value).toBe('Draft bio')
  })

  it('disables the fieldset until the async handler settles', async () => {
    let resolve!: () => void
    const pending = new Promise<void>((done) => {
      resolve = done
    })
    const fixture = render(PendingHost, (instance) => {
      instance.save = () => pending
    })
    fireEvent.submit(formOf(fixture))
    fixture.detectChanges()
    expect(fieldsetOf(fixture).disabled).toBe(true)
    resolve()
    await vi.waitFor(() => {
      fixture.detectChanges()
      expect(fieldsetOf(fixture).disabled).toBe(false)
    })
    expect(alertText()).toBeNull()
  })

  it('keeps native action/method forms and successful forms free of error UI', () => {
    const fixture = render(NativeHost)
    const element = formOf(fixture)
    expect(element.action).toMatch(/\/search$/)
    expect(element.method).toBe('get')
    expect(fireEvent.submit(element)).toBe(true)
    expect(alertText()).toBeNull()
  })

  it('lets a controlled error clear an internally captured rejection', async () => {
    const save = async (): Promise<void> => {
      throw new Error('Rejected')
    }
    const fixture = render(AsyncSaveHost, (instance) => {
      instance.save = save
    })
    fireEvent.submit(formOf(fixture))
    await vi.waitFor(() => {
      fixture.detectChanges()
      expect(alertText()).toBe('Rejected')
    })
    // The caller now passes its own `submitError` (explicitly undefined): the
    // internal failure is superseded, exactly as React's `Object.hasOwn` check
    // treats a present-but-undefined prop. Angular writes an input by
    // assigning the property, which is what this does.
    const formDebug = fixture.debugElement.query(By.directive(Form))
    const form: InstanceType<typeof Form> = formDebug.componentInstance
    const cdr = formDebug.injector.get(ChangeDetectorRef)
    form.submitError = undefined
    cdr.detectChanges()
    expect(alertText()).toBeNull()
  })

  it('handles an async data-handler rejection even when the native handler throws too', async () => {
    const fixture = render(BothHandlersHost)
    fireEvent.submit(formOf(fixture))
    await vi.waitFor(() => {
      fixture.detectChanges()
      expect(alertText()).toBe('Data rejected')
    })
  })

  it('renders a real HTTP client 400 response without a caller-owned error adapter', async () => {
    const request = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            errors: { email: ['is already taken'], displayName: ['is too short'] },
          }),
          { status: 400, headers: { 'content-type': 'application/json' } },
        ),
    )
    vi.stubGlobal('fetch', request)
    const http = createFetchClient({ baseURL: 'https://accounts.example/api' })
    const fixture = render(HttpHost, (instance) => {
      instance.save = async (data) => {
        await http.post('/registrations', data)
      }
    })
    fireEvent.submit(formOf(fixture))
    await vi.waitFor(() => {
      fixture.detectChanges()
      expect(alertText() ?? '').toContain('email is already taken')
    })
    expect(
      within(document.body)
        .getAllByRole('listitem')
        .map((node) => node.textContent),
    ).toEqual(['email is already taken', 'displayName is too short'])
    expect(request).toHaveBeenCalledOnce()
    expect(fieldsetOf(fixture).disabled).toBe(false)
  })

  it("shows a refused request's { error } sentence, not the transport's status line", async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              error: 'Invalid credentials.',
              errorKey: 'user.error.invalidCredentials',
            }),
            { status: 401, headers: { 'content-type': 'application/json' } },
          ),
      ),
    )
    const http = createFetchClient({ baseURL: 'https://accounts.example/api' })
    const fixture = render(HttpHost, (instance) => {
      instance.save = async (data) => {
        await http.post('/users/log-in', data)
      }
    })
    fireEvent.submit(formOf(fixture))
    await vi.waitFor(() => {
      fixture.detectChanges()
      expect(alertText()).toBe('Invalid credentials.')
    })
  })

  it("shows a plain Error's own message", async () => {
    const fixture = render(HttpHost, (instance) => {
      instance.save = async () => {
        throw new Error('Passwords do not match.')
      }
    })
    fireEvent.submit(formOf(fixture))
    await vi.waitFor(() => {
      fixture.detectChanges()
      expect(alertText()).toBe('Passwords do not match.')
    })
  })

  it('supports JS-validated forms with noValidate + onFormSubmit(data, meta) across multiple submitters while preserving native forms', async () => {
    const submissions: Array<{ title: string; intent: string }> = []
    const fixture = render(JsValidatedAndNativeHost, (instance) => {
      instance.save = async (data, meta) => {
        const title = String(data.title ?? '').trim()
        const intent = meta?.submitter?.value ?? 'publish'
        if (!title) {
          throw new Error(`Title required for ${intent}.`)
        }
        submissions.push({ title, intent })
      }
    })

    const view = within(fixture.nativeElement as HTMLElement)
    const jsForm = view.getByTestId('js-form') as HTMLFormElement
    const nativeForm = view.getByTestId('native-form') as HTMLFormElement
    expect(jsForm.noValidate).toBe(true)
    expect(nativeForm.noValidate).toBe(false)

    // Both submitter buttons invoke JS validation even when required input is empty.
    view.getByRole('button', { name: 'Save draft' }).click()
    await vi.waitFor(() => {
      fixture.detectChanges()
      expect(alertText()).toBe('Title required for draft.')
      expect((jsForm.querySelector('fieldset') as HTMLFieldSetElement).disabled).toBe(false)
    })

    view.getByRole('button', { name: 'Publish' }).click()
    await vi.waitFor(() => {
      fixture.detectChanges()
      expect(alertText()).toBe('Title required for publish.')
      expect((jsForm.querySelector('fieldset') as HTMLFieldSetElement).disabled).toBe(false)
    })

    // Filling the input and clicking Save draft submits with the clicked submitter metadata.
    const titleInput = jsForm.querySelector('input[name="title"]') as HTMLInputElement
    fireEvent.input(titleInput, { target: { value: 'Quarterly invoice' } })
    view.getByRole('button', { name: 'Save draft' }).click()
    await vi.waitFor(() => {
      fixture.detectChanges()
      expect(alertText()).toBeNull()
      expect(submissions).toEqual([{ title: 'Quarterly invoice', intent: 'draft' }])
    })

    // Native action/method form retains native submission.
    expect(nativeForm.action).toMatch(/\/catalog\/search$/)
    expect(nativeForm.method).toBe('get')
    expect(fireEvent.submit(nativeForm)).toBe(true)
  })
})
