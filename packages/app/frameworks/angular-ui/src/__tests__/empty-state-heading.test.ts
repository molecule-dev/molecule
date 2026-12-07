// @vitest-environment jsdom
/**
 * EmptyState renders its title as an `<h2>` so empty pages do not skip from
 * `<h1>` to `<h3>`.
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
import { getByRole } from '@testing-library/dom'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { provideDomPlacement } from '@molecule/app-angular'

vi.mock('@molecule/app-ui', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getClassMap: () => ({
    cn: (...cls: unknown[]) => cls.filter((c) => typeof c === 'string' && c.length > 0).join(' '),
    emptyState: 'empty-state',
    emptyStateIcon: 'empty-state-icon',
    emptyStateTitle: 'empty-state-title',
    emptyStateDescription: 'empty-state-description',
    emptyStateAction: 'empty-state-action',
  }),
}))

const { EmptyState } = await import('../components/empty-state.component.js')

let appRef: ApplicationRef | null = null

afterEach(() => {
  appRef?.destroy()
  appRef = null
  document.body.innerHTML = ''
})

describe('EmptyState heading level', () => {
  it('renders its title as an h2 so empty pages do not skip from h1 to h3', async () => {
    const Host: Type<unknown> = Component({
      changeDetection: ChangeDetectionStrategy.Eager,
      selector: 'div[data-test-empty-state-host]',
      standalone: true,
      imports: [EmptyState],
      template: `<div mol-empty-state title="No items yet" description="Add one."></div>`,
    })(class EmptyStateHeadingHostComponent {})

    appRef = await createApplication({
      providers: [provideZonelessChangeDetection(), provideDomPlacement()],
    })
    const ref = createComponent(Host, { environmentInjector: appRef.injector })
    document.body.appendChild(ref.location.nativeElement as HTMLElement)
    appRef.attachView(ref.hostView)
    appRef.tick()

    const heading = getByRole(document.body, 'heading', { level: 2 })
    expect(heading.textContent).toBe('No items yet')
    expect(document.querySelector('h3')).toBeNull()
  })
})
