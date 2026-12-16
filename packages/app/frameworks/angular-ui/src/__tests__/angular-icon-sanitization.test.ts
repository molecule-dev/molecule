// @vitest-environment jsdom
/**
 * Angular Icon / MolIconSvg transitions and DomSanitizer SVG rendering on
 * MoleculeAlert, MoleculeInput and MoleculeToast.
 *
 * @module
 */
import '@angular/compiler'
import {
  ChangeDetectionStrategy,
  Component,
  provideZonelessChangeDetection,
  signal,
  type Type,
  type WritableSignal,
} from '@angular/core'
import { TestBed } from '@angular/core/testing'
import { platformBrowser } from '@angular/platform-browser'
import { BrowserTestingModule } from '@angular/platform-browser/testing'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import { provideDomPlacement } from '@molecule/app-angular'
import type { IconData, IconName } from '@molecule/app-icons'
import { setClassMap, type UIClassMap } from '@molecule/app-ui'

import type { ResolvedIcon } from '../utilities/render-icon.js'

const FUNCTION_CLASSMAP_MEMBERS = new Set([
  'alert',
  'button',
  'input',
  'label',
  'fieldLabelInside',
  'toast',
  'toastContainer',
])

const testClassMap = new Proxy(
  {},
  {
    get(_target, prop) {
      if (typeof prop !== 'string') return undefined
      if (prop === 'cn') {
        return (...classes: unknown[]) =>
          classes.filter((c) => typeof c === 'string' && c).join(' ')
      }
      if (FUNCTION_CLASSMAP_MEMBERS.has(prop)) {
        return () => `cm-${prop}`
      }
      return `cm-${prop}`
    },
  },
) as unknown as UIClassMap

vi.mock('@molecule/app-icons', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getIcon: vi.fn(),
}))

const { getIcon } = await import('@molecule/app-icons')
const { Icon } = await import('../components/icon.component.js')
const { MoleculeAlert } = await import('../components/molecule/alert.component.js')
const { MoleculeInput } = await import('../components/molecule/input.component.js')
const { MoleculeToast } = await import('../components/molecule/toast.component.js')
const { MolIconSvg, resolveIcon } = await import('../utilities/render-icon.js')

const getIconMock = vi.mocked(getIcon)

const pathIcon: IconData = {
  viewBox: '0 0 20 20',
  paths: [{ d: 'M1 1L19 19' }],
}

const rawSvgIcon: IconData = {
  viewBox: '0 0 20 20',
  paths: [],
  svg: '<circle cx="10" cy="10" r="4"></circle>',
}

beforeAll(() => {
  TestBed.initTestEnvironment(BrowserTestingModule, platformBrowser())
})

afterAll(() => {
  TestBed.resetTestEnvironment()
})

afterEach(() => {
  TestBed.resetTestingModule()
  getIconMock.mockReset()
  document.body.innerHTML = ''
})

describe('Angular Icon and MolIconSvg raw-svg transitions', () => {
  it('switches Icon cleanly from raw svg glyph to paths glyph and placeholder without crashing', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      interface HostState {
        name: WritableSignal<IconName>
      }
      const Host: Type<HostState> = Component({
        changeDetection: ChangeDetectionStrategy.Eager,
        selector: 'mol-icon-switch-host',
        standalone: true,
        imports: [Icon],
        template: `<svg mol-icon-root [name]="name()"></svg>`,
      })(
        class implements HostState {
          name = signal<IconName>('star')
        },
      )

      getIconMock.mockReturnValueOnce(rawSvgIcon)
      TestBed.configureTestingModule({
        imports: [Host],
        providers: [provideZonelessChangeDetection(), provideDomPlacement()],
      })
      const fixture = TestBed.createComponent(Host)
      fixture.detectChanges()
      const svg = fixture.nativeElement.querySelector('svg') as SVGSVGElement
      expect(svg.querySelector('circle')).not.toBeNull()
      expect(svg.querySelector('path')).toBeNull()

      getIconMock.mockReturnValueOnce(pathIcon)
      fixture.componentInstance.name.set('home')
      fixture.detectChanges()
      expect(svg.querySelector('circle')).toBeNull()
      expect(svg.querySelector('path')?.getAttribute('d')).toBe('M1 1L19 19')

      getIconMock.mockImplementationOnce(() => {
        throw new Error('missing')
      })
      fixture.componentInstance.name.set('unknown-glyph' as IconName)
      fixture.detectChanges()
      expect(svg.querySelector('path')).toBeNull()
      expect(svg.querySelector('circle')?.getAttribute('opacity')).toBe('0.15')
    } finally {
      warnSpy.mockRestore()
    }
  })

  it('switches MolIconSvg cleanly from raw svg glyph to paths glyph without stale children', () => {
    interface HostState {
      data: WritableSignal<ResolvedIcon | undefined>
    }
    const Host: Type<HostState> = Component({
      changeDetection: ChangeDetectionStrategy.Eager,
      selector: 'mol-render-icon-switch-host',
      standalone: true,
      imports: [MolIconSvg],
      template: `<svg mol-icon [data]="data()"></svg>`,
    })(
      class implements HostState {
        data = signal<ResolvedIcon | undefined>(undefined)
      },
    )

    getIconMock.mockReturnValueOnce(rawSvgIcon)
    TestBed.configureTestingModule({
      imports: [Host],
      providers: [provideZonelessChangeDetection(), provideDomPlacement()],
    })
    const fixture = TestBed.createComponent(Host)
    fixture.componentInstance.data.set(resolveIcon('star'))
    fixture.detectChanges()
    const svg = fixture.nativeElement.querySelector('svg') as SVGSVGElement
    expect(svg.innerHTML).toBe('<circle cx="10" cy="10" r="4"></circle>')

    getIconMock.mockReturnValueOnce(pathIcon)
    fixture.componentInstance.data.set(resolveIcon('home'))
    fixture.detectChanges()
    expect(svg.querySelector('circle')).toBeNull()
    expect(svg.querySelector('path')?.getAttribute('d')).toBe('M1 1L19 19')
  })

  it('renders SVG icons on MoleculeAlert, MoleculeInput and MoleculeToast via DomSanitizer', () => {
    setClassMap(testClassMap)
    getIconMock.mockReturnValue(pathIcon)
    const Host: Type<unknown> = Component({
      changeDetection: ChangeDetectionStrategy.Eager,
      selector: 'mol-legacy-svg-host',
      standalone: true,
      imports: [MoleculeAlert, MoleculeInput, MoleculeToast],
      template: `
        <mol-alert status="info" [dismissible]="true" title="Heads up">Details</mol-alert>
        <mol-input [clearable]="true" value="hello"></mol-input>
        <mol-toast status="success" [duration]="0" [dismissible]="true" title="Saved"></mol-toast>
      `,
    })(class {})

    TestBed.configureTestingModule({
      imports: [Host],
      providers: [provideZonelessChangeDetection(), provideDomPlacement()],
    })
    const fixture = TestBed.createComponent(Host)
    fixture.detectChanges()

    const alertSvgs = fixture.nativeElement.querySelectorAll('mol-alert svg')
    const inputSvgs = fixture.nativeElement.querySelectorAll('mol-input svg')
    const toastSvgs = fixture.nativeElement.querySelectorAll('mol-toast svg')
    expect(alertSvgs.length).toBe(2)
    expect(inputSvgs.length).toBe(1)
    expect(toastSvgs.length).toBe(2)
  })
})
