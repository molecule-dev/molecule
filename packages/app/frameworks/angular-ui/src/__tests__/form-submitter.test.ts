// @vitest-environment jsdom
import '@angular/compiler'
import {
  ChangeDetectionStrategy,
  Component,
  provideZonelessChangeDetection,
  type Type,
} from '@angular/core'
import { type ComponentFixture, TestBed } from '@angular/core/testing'
import { platformBrowser } from '@angular/platform-browser'
import { BrowserTestingModule } from '@angular/platform-browser/testing'
import { fireEvent, within } from '@testing-library/dom'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { provideDomPlacement } from '@molecule/app-angular'
import type { FormProps } from '@molecule/app-ui'
import { createEchoClassMap, setClassMap } from '@molecule/app-ui'

import { Form } from '../components/form.component.js'

const MultiSubmitterHost = Component({
  changeDetection: ChangeDetectionStrategy.Eager,
  selector: 'mol-spec-form-submitter-host',
  standalone: true,
  imports: [Form],
  template: `<form mol-form [onFormSubmit]="save">
    <input name="title" [value]="title" />
    <button type="submit" name="intent" value="draft">Save Draft</button>
    <button type="submit" name="intent" value="publish">Publish</button>
  </form>`,
})(
  class MultiSubmitterHostComponent {
    title = 'My Post'
    save: NonNullable<FormProps['onFormSubmit']> = () => {}
  },
)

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

beforeEach(() => {
  setClassMap(createEchoClassMap())
})

afterEach(() => {
  TestBed.resetTestingModule()
  document.body.innerHTML = ''
})

describe('Form multi-submitter support', () => {
  it('includes the clicked submit button in FormData and passes meta.submitter to onFormSubmit', async () => {
    const onFormSubmit = vi.fn()
    const fixture = render(MultiSubmitterHost, (instance) => {
      instance.save = onFormSubmit
    })
    const view = within(fixture.nativeElement as HTMLElement)

    view.getByRole('button', { name: 'Save Draft' }).click()
    await vi.waitFor(() => {
      fixture.detectChanges()
      expect(onFormSubmit).toHaveBeenCalledTimes(1)
      expect(
        (fixture.nativeElement.querySelector('fieldset') as HTMLFieldSetElement).disabled,
      ).toBe(false)
    })
    expect(onFormSubmit).toHaveBeenNthCalledWith(
      1,
      { title: 'My Post', intent: 'draft' },
      { submitter: { name: 'intent', value: 'draft' } },
    )

    view.getByRole('button', { name: 'Publish' }).click()
    await vi.waitFor(() => {
      fixture.detectChanges()
      expect(onFormSubmit).toHaveBeenCalledTimes(2)
    })
    expect(onFormSubmit).toHaveBeenNthCalledWith(
      2,
      { title: 'My Post', intent: 'publish' },
      { submitter: { name: 'intent', value: 'publish' } },
    )
  })

  it('omits meta when the form is submitted without a submitter', async () => {
    const onFormSubmit = vi.fn()
    const fixture = render(MultiSubmitterHost, (instance) => {
      instance.title = 'Direct Submit'
      instance.save = onFormSubmit
    })

    fireEvent.submit(fixture.nativeElement.querySelector('form') as HTMLFormElement)
    await vi.waitFor(() => {
      fixture.detectChanges()
      expect(onFormSubmit).toHaveBeenCalledTimes(1)
    })
    expect(onFormSubmit).toHaveBeenCalledExactlyOnceWith({ title: 'Direct Submit' })
  })
})
