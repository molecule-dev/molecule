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
import type { IconData, IconSet } from '@molecule/app-icons'
import { setIconSet } from '@molecule/app-icons'
import { createEchoClassMap, setClassMap } from '@molecule/app-ui'

import { Pagination } from '../components/pagination.component.js'

const stubIcon: IconData = { paths: [{ d: 'M0 0' }], viewBox: '0 0 16 16' }
const iconSet: IconSet = {
  'chevron-left': stubIcon,
  'chevron-right': stubIcon,
  'chevrons-left': stubIcon,
  'chevrons-right': stubIcon,
  'ellipsis-horizontal': stubIcon,
}

const PaginationHost = Component({
  changeDetection: ChangeDetectionStrategy.Eager,
  selector: 'mol-spec-pagination-empty-host',
  standalone: true,
  imports: [Pagination],
  template: `<nav
    mol-pagination
    [page]="page"
    [totalPages]="totalPages"
    [showFirstLast]="showFirstLast"
    (change)="onChange($event)"
  ></nav>`,
})(
  class PaginationHostComponent {
    page = 1
    totalPages = 0
    showFirstLast = true
    onChange: (page: number) => void = () => {}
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
  setIconSet(iconSet)
})

afterEach(() => {
  TestBed.resetTestingModule()
  document.body.innerHTML = ''
})

describe('Pagination empty page 2+ recovery', () => {
  it('enables Previous/First to escape page 2 when totalPages is 0 and disables Next/Last', () => {
    const onChange = vi.fn()
    const fixture = render(PaginationHost, (instance) => {
      instance.page = 2
      instance.totalPages = 0
      instance.onChange = onChange
    })
    const view = within(fixture.nativeElement as HTMLElement)

    const prev = view.getByRole('button', { name: 'Go to previous page' }) as HTMLButtonElement
    const first = view.getByRole('button', { name: 'Go to first page' }) as HTMLButtonElement
    const next = view.getByRole('button', { name: 'Go to next page' }) as HTMLButtonElement
    const last = view.getByRole('button', { name: 'Go to last page' }) as HTMLButtonElement

    expect(prev.disabled).toBe(false)
    expect(first.disabled).toBe(false)
    expect(next.disabled).toBe(true)
    expect(last.disabled).toBe(true)

    fireEvent.click(prev)
    expect(onChange).toHaveBeenCalledExactlyOnceWith(1)

    onChange.mockClear()
    fireEvent.click(first)
    expect(onChange).toHaveBeenCalledExactlyOnceWith(1)

    onChange.mockClear()
    fireEvent.click(next)
    fireEvent.click(last)
    expect(onChange).not.toHaveBeenCalled()
  })

  it('escapes page 3 directly to page 1 when totalPages is 1 and disables Next/Last', () => {
    const onChange = vi.fn()
    const fixture = render(PaginationHost, (instance) => {
      instance.page = 3
      instance.totalPages = 1
      instance.onChange = onChange
    })
    const view = within(fixture.nativeElement as HTMLElement)

    const prev = view.getByRole('button', { name: 'Go to previous page' }) as HTMLButtonElement
    const first = view.getByRole('button', { name: 'Go to first page' }) as HTMLButtonElement
    const next = view.getByRole('button', { name: 'Go to next page' }) as HTMLButtonElement
    const last = view.getByRole('button', { name: 'Go to last page' }) as HTMLButtonElement

    expect(prev.disabled).toBe(false)
    expect(first.disabled).toBe(false)
    expect(next.disabled).toBe(true)
    expect(last.disabled).toBe(true)

    fireEvent.click(prev)
    expect(onChange).toHaveBeenCalledExactlyOnceWith(1)

    onChange.mockClear()
    fireEvent.click(first)
    expect(onChange).toHaveBeenCalledExactlyOnceWith(1)
  })

  it('disables both Previous and Next on page 1 when totalPages is 0', () => {
    const onChange = vi.fn()
    const fixture = render(PaginationHost, (instance) => {
      instance.page = 1
      instance.totalPages = 0
      instance.onChange = onChange
    })
    const view = within(fixture.nativeElement as HTMLElement)

    expect(
      (view.getByRole('button', { name: 'Go to previous page' }) as HTMLButtonElement).disabled,
    ).toBe(true)
    expect(
      (view.getByRole('button', { name: 'Go to first page' }) as HTMLButtonElement).disabled,
    ).toBe(true)
    expect(
      (view.getByRole('button', { name: 'Go to next page' }) as HTMLButtonElement).disabled,
    ).toBe(true)
    expect(
      (view.getByRole('button', { name: 'Go to last page' }) as HTMLButtonElement).disabled,
    ).toBe(true)
  })
})
