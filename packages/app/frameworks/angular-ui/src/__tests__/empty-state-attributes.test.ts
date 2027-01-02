// @vitest-environment jsdom
/**
 * Angular port of `@molecule/app-ui-react`'s `empty-state-attributes` test.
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
  signal,
  type Type,
  ViewChild,
} from '@angular/core'
import { createApplication } from '@angular/platform-browser'
import { getByRole } from '@testing-library/dom'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { provideDomPlacement } from '@molecule/app-angular'

vi.mock('@molecule/app-ui', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getClassMap: () => ({
    cn: (...cls: unknown[]) => cls.filter((c) => typeof c === 'string' && c.length > 0).join(' '),
    button: () => 'button',
    spinner: () => 'spinner',
    formError: 'form-error',
    emptyState: 'empty-state',
    emptyStateIcon: 'empty-state-icon',
    emptyStateTitle: 'empty-state-title',
    emptyStateDescription: 'empty-state-description',
    emptyStateAction: 'empty-state-action',
  }),
}))

const { ConfirmButton } = await import('../components/confirm-button.component.js')
const { EmptyState } = await import('../components/empty-state.component.js')

let appRef: ApplicationRef | null = null
let hostSeq = 0

afterEach(() => {
  appRef?.destroy()
  appRef = null
  document.body.innerHTML = ''
})

describe('EmptyState root attributes and destructive delete lifecycle', () => {
  it('forwards root data-*, aria-*, id, role, and ref while keeping h2 heading semantics', async () => {
    class AttributesHostComponent {
      empty?: InstanceType<typeof EmptyState>
    }
    ViewChild(EmptyState)(AttributesHostComponent.prototype, 'empty')
    const Host: Type<AttributesHostComponent> = Component({
      changeDetection: ChangeDetectionStrategy.Eager,
      selector: `div[data-test-empty-attrs-${++hostSeq}]`,
      standalone: true,
      imports: [EmptyState],
      template: `<div
        mol-empty-state
        title="No projects yet"
        description="Create one to begin."
        id="projects-empty-state"
        role="status"
        aria-label="Empty projects list"
        data-mol-id="projects-empty"
        data-testid="empty-root"
        data-section="catalog"
        [disabled]="true"
      ></div>`,
    })(AttributesHostComponent)

    appRef = await createApplication({
      providers: [provideZonelessChangeDetection(), provideDomPlacement()],
    })
    const ref = createComponent(Host, { environmentInjector: appRef.injector })
    document.body.appendChild(ref.location.nativeElement as HTMLElement)
    appRef.attachView(ref.hostView)
    appRef.tick()

    const root = document.querySelector('div[mol-empty-state]') as HTMLDivElement
    expect(ref.instance.empty?.element()).toBe(root)
    expect(root.id).toBe('projects-empty-state')
    expect(root.getAttribute('role')).toBe('status')
    expect(root.getAttribute('aria-label')).toBe('Empty projects list')
    expect(root.getAttribute('data-mol-id')).toBe('projects-empty')
    expect(root.getAttribute('data-testid')).toBe('empty-root')
    expect(root.getAttribute('data-section')).toBe('catalog')
    expect(root.hasAttribute('disabled')).toBe(false)
    expect(getByRole(document.body, 'heading', { level: 2 }).textContent).toBe('No projects yet')
  })

  it('preserves explicit automationId and testId precedence over raw data-mol-id and data-testid', async () => {
    const Host: Type<unknown> = Component({
      changeDetection: ChangeDetectionStrategy.Eager,
      selector: `div[data-test-empty-prec-${++hostSeq}]`,
      standalone: true,
      imports: [EmptyState],
      template: `<div
        mol-empty-state
        title="No invoices"
        automationId="explicit-mol-id"
        data-mol-id="raw-mol-id"
        testId="explicit-test-id"
        data-testid="raw-test-id"
      ></div>`,
    })(class PrecedenceHostComponent {})

    appRef = await createApplication({
      providers: [provideZonelessChangeDetection(), provideDomPlacement()],
    })
    const ref = createComponent(Host, { environmentInjector: appRef.injector })
    document.body.appendChild(ref.location.nativeElement as HTMLElement)
    appRef.attachView(ref.hostView)
    appRef.tick()

    const root = document.querySelector('div[mol-empty-state]') as HTMLDivElement
    expect(root.getAttribute('data-mol-id')).toBe('explicit-mol-id')
    expect(root.getAttribute('data-testid')).toBe('explicit-test-id')
  })

  it('transitions from a multi-item list to settled remaining items and then EmptyState across destructive deletes and reload', async () => {
    let persisted = [
      { id: 'item-1', name: 'Alpha' },
      { id: 'item-2', name: 'Beta' },
    ]
    const deleteOnServer = async (id: string): Promise<void> => {
      await Promise.resolve()
      persisted = persisted.filter((entry) => entry.id !== id)
    }

    const makeHost = () => {
      class CollectionHostComponent {
        items = [...persisted]
        makeConfirm(id: string): () => Promise<void> {
          return async () => {
            await deleteOnServer(id)
            this.items = [...persisted]
          }
        }
      }
      return Component({
        changeDetection: ChangeDetectionStrategy.Eager,
        selector: `div[data-test-empty-del-${++hostSeq}]`,
        standalone: true,
        imports: [EmptyState, ConfirmButton],
        template: `@if (items.length === 0) {
          <div
            mol-empty-state
            data-mol-id="collection-empty"
            title="No items remaining"
            description="Add a new record."
          ></div>
        } @else {
          <ul data-mol-id="collection-list">
            @for (item of items; track item.id) {
              <li [attr.data-mol-id]="'row-' + item.id">
                <span>{{ item.name }}</span>
                <button
                  mol-confirm-button
                  [label]="'Delete ' + item.name"
                  [confirmLabel]="'Confirm ' + item.name + '?'"
                  [onConfirm]="makeConfirm(item.id)"
                ></button>
              </li>
            }
          </ul>
        }`,
      })(CollectionHostComponent)
    }

    appRef = await createApplication({
      providers: [provideZonelessChangeDetection(), provideDomPlacement()],
    })
    const ref = createComponent(makeHost(), { environmentInjector: appRef.injector })
    document.body.appendChild(ref.location.nativeElement as HTMLElement)
    appRef.attachView(ref.hostView)
    appRef.tick()

    const deleteAlpha = getByRole(document.body, 'button', { name: 'Delete Alpha' })
    deleteAlpha.click()
    appRef.tick()
    deleteAlpha.click()
    appRef.tick()
    await new Promise((resolve) => setTimeout(resolve, 0))
    appRef.tick()

    const listAfterFirst = document.querySelector('[data-mol-id="collection-list"]')
    expect(listAfterFirst).not.toBeNull()
    expect(listAfterFirst?.querySelectorAll('li')).toHaveLength(1)
    expect(listAfterFirst?.textContent).toContain('Beta')
    expect(document.querySelector('[data-mol-id="collection-empty"]')).toBeNull()

    const deleteBeta = getByRole(document.body, 'button', { name: 'Delete Beta' })
    deleteBeta.click()
    appRef.tick()
    deleteBeta.click()
    appRef.tick()
    await new Promise((resolve) => setTimeout(resolve, 0))
    appRef.tick()

    expect(document.querySelector('[data-mol-id="collection-list"]')).toBeNull()
    expect(document.querySelector('[data-mol-id="collection-empty"]')).not.toBeNull()
    expect(getByRole(document.body, 'heading', { level: 2 }).textContent).toBe('No items remaining')

    appRef.destroy()
    appRef = null
    document.body.innerHTML = ''

    appRef = await createApplication({
      providers: [provideZonelessChangeDetection(), provideDomPlacement()],
    })
    const reloadRef = createComponent(makeHost(), { environmentInjector: appRef.injector })
    document.body.appendChild(reloadRef.location.nativeElement as HTMLElement)
    appRef.attachView(reloadRef.hostView)
    appRef.tick()

    expect(document.querySelector('[data-mol-id="collection-list"]')).toBeNull()
    expect(document.querySelector('[data-mol-id="collection-empty"]')).not.toBeNull()
    expect(getByRole(document.body, 'heading', { level: 2 }).textContent).toBe('No items remaining')
  })

  it('removes data-mol-id and data-testid when automationId and testId transition from an explicit value to undefined', async () => {
    class ToggleHostComponent {
      readonly molId = signal<string | undefined>('foo')
      readonly tId = signal<string | undefined>('bar')
      readonly fallbackMolId = signal<string | undefined>('override-mol')
      readonly fallbackTestId = signal<string | undefined>('override-test')
    }
    const Host: Type<ToggleHostComponent> = Component({
      changeDetection: ChangeDetectionStrategy.Eager,
      selector: `div[data-test-empty-clear-${++hostSeq}]`,
      standalone: true,
      imports: [EmptyState],
      template: `<div
        id="dynamic-only"
        mol-empty-state
        title="Dynamic only"
        [automationId]="molId()"
        [testId]="tId()"
      ></div>
      <div
        id="with-static-fallback"
        mol-empty-state
        title="With static fallback"
        data-mol-id="static-mol"
        data-testid="static-test"
        [automationId]="fallbackMolId()"
        [testId]="fallbackTestId()"
      ></div>`,
    })(ToggleHostComponent)

    appRef = await createApplication({
      providers: [provideZonelessChangeDetection(), provideDomPlacement()],
    })
    const ref = createComponent(Host, { environmentInjector: appRef.injector })
    document.body.appendChild(ref.location.nativeElement as HTMLElement)
    appRef.attachView(ref.hostView)
    appRef.tick()

    const dynamicRoot = document.getElementById('dynamic-only') as HTMLDivElement
    const fallbackRoot = document.getElementById('with-static-fallback') as HTMLDivElement
    expect(dynamicRoot.getAttribute('data-mol-id')).toBe('foo')
    expect(dynamicRoot.getAttribute('data-testid')).toBe('bar')
    expect(fallbackRoot.getAttribute('data-mol-id')).toBe('override-mol')
    expect(fallbackRoot.getAttribute('data-testid')).toBe('override-test')

    // Clearing automationId and testId removes the attributes rather than reading back stale host attrs.
    ref.instance.molId.set(undefined)
    ref.instance.tId.set(undefined)
    ref.instance.fallbackMolId.set(undefined)
    ref.instance.fallbackTestId.set(undefined)
    appRef.tick()

    expect(dynamicRoot.hasAttribute('data-mol-id')).toBe(false)
    expect(dynamicRoot.hasAttribute('data-testid')).toBe(false)
    expect(fallbackRoot.getAttribute('data-mol-id')).toBe('static-mol')
    expect(fallbackRoot.getAttribute('data-testid')).toBe('static-test')
  })
})
