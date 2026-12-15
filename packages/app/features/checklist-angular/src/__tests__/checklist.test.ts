// @vitest-environment jsdom
/**
 * Unit tests of the Angular `Checklist` — the port of
 * `@molecule/app-checklist-react`'s own suite. The React suite renders the
 * component with mocked UI dependencies and asserts the markup; this port
 * mounts the same tree through Angular's real renderer and asserts the same
 * markup strings.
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
} from '@angular/core'
import { createApplication } from '@angular/platform-browser'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { provideDomPlacement } from '@molecule/app-angular'

// A ClassMap mock that gives each member a `cm-` token (e.g. `cm-stack`), so
// tests can assert which cm.* member a class came from without naming the
// class of any styling library — the same tokens the React tests' proxy
// produces. Angular binds static tokens and method results to `[class]`, so
// the tokens are strings here (Angular's class binding rejects a function).
vi.mock('@molecule/app-ui', async (importOriginal) => {
  const cn = (...cls: unknown[]): string =>
    cls
      .flat(Infinity)
      .map((c) => (typeof c === 'function' ? c() : c))
      .filter((c) => typeof c === 'string' && c.length > 0)
      .join(' ')
  return {
    ...(await importOriginal<Record<string, unknown>>()),
    getClassMap: () => ({
      cn,
      stack: () => 'cm-stack',
      flex: () => 'cm-flex',
      textSize: () => 'cm-textSize',
      fontWeight: () => 'cm-fontWeight',
      progress: () => 'cm-progress',
      progressHeight: () => 'cm-progressHeight',
      progressBar: () => 'cm-progressBar',
      progressColor: () => 'cm-progressColor',
      shrink0: 'cm-shrink0',
      flex1: 'cm-flex1',
    }),
  }
})

// The Checkbox marker the React tests mock `@molecule/app-ui-react` with: an
// input carrying `data-checkbox`.
vi.mock('@molecule/app-ui-angular', async (importOriginal) => {
  const { Component } = await import('@angular/core')
  return {
    ...(await importOriginal<Record<string, unknown>>()),
    Checkbox: Component({
      changeDetection: ChangeDetectionStrategy.Eager,
      selector: 'div[mol-checkbox]',
      standalone: true,
      inputs: ['checked', 'disabled'],
      host: { 'data-checkbox': '' },
      template: `<input type="checkbox" [checked]="checked" [disabled]="disabled" />`,
    })(
      class MockCheckbox {
        /** Whether the checkbox is checked. */
        checked?: boolean
        /** Whether the checkbox is disabled. */
        disabled?: boolean
      },
    ),
  }
})

// `t(key, values, opts)` interpolates `{{name}}` into the supplied
// `defaultValue`, as the i18n core does.
vi.mock('@molecule/app-angular', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useTranslation: () => ({
    t: (
      _key: string,
      values: Record<string, unknown> | undefined,
      opts?: { defaultValue?: string },
    ) => {
      let out = opts?.defaultValue ?? _key
      if (values)
        for (const [k, v] of Object.entries(values)) out = out.replace(`{{${k}}}`, String(v))
      return out
    },
  }),
}))

const { Checklist } = await import('../checklist.component.js')

/** A mounted spec host: its DOM and a teardown. */
interface Mounted {
  /** The host element whose children the component template produced. */
  readonly host: HTMLElement
  /** Destroys the app and removes the host. */
  destroy(): Promise<void>
}

const mounted: Mounted[] = []
/** Counter making each JIT host's component id unique (Angular's NG0912). */
let hostCount = 0

/**
 * Mounts the checklist through a JIT host template, written exactly the way an
 * Angular app would write it.
 *
 * @param props - The props object the template reads as `p['name']`.
 * @returns The mounted host.
 */
async function render(props: Record<string, unknown>, projected = ''): Promise<Mounted> {
  const Host = Component({
    selector: 'mol-spec-host',
    standalone: true,
    imports: [Checklist],
    changeDetection: ChangeDetectionStrategy.Eager,
    host: { 'data-spec-host': String(++hostCount) },
    template: `<div mol-checklist [items]="p['items']" [onToggle]="p['onToggle']" [showProgress]="p['showProgress']" [title]="p['title']" [className]="p['className']">${projected}</div>`,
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
  await appRef.whenStable()
  appRef.tick()
  const entry: Mounted = {
    host,
    destroy: async () => {
      appRef.destroy()
      host.remove()
    },
  }
  mounted.push(entry)
  return entry
}

afterEach(async () => {
  for (const m of mounted.splice(0)) await m.destroy()
})

const items = [
  { id: 'a', label: 'Set up profile', completed: true },
  { id: 'b', label: 'Invite team', completed: false, description: 'Add at least one teammate' },
]

describe('Checklist', () => {
  it('renders every item label', async () => {
    const m = await render({ items, onToggle: () => {} })
    expect(m.host.innerHTML).toContain('Set up profile')
    expect(m.host.innerHTML).toContain('Invite team')
  })

  it('renders an item description when present', async () => {
    const m = await render({ items, onToggle: () => {} })
    expect(m.host.innerHTML).toContain('Add at least one teammate')
  })

  it('renders the progress summary and bar by default', async () => {
    const m = await render({ items, onToggle: () => {} })
    expect(m.host.innerHTML).toContain('1 of 2 complete')
    expect(m.host.innerHTML).toContain('50%')
    expect(m.host.innerHTML).toContain('width: 50%')
  })

  it('omits the progress block when showProgress is false', async () => {
    const m = await render({ items, onToggle: () => {}, showProgress: false })
    expect(m.host.innerHTML).not.toContain('complete')
    expect(m.host.innerHTML).not.toContain('width: 50%')
  })

  it('renders the title when present and omits it otherwise', async () => {
    const titled = await render({ items, onToggle: () => {}, title: 'Get started' })
    expect(titled.host.innerHTML).toContain('Get started')
    const plain = await render({ items, onToggle: () => {} })
    expect(plain.host.innerHTML).not.toContain('<h3')
  })

  it('strikes through completed items', async () => {
    const m = await render({ items, onToggle: () => {} })
    // The strikethrough is an inline style, so the assertion reads the style text.
    expect(m.host.innerHTML).toContain('text-decoration: line-through')
  })

  it('forwards className', async () => {
    const m = await render({ items, onToggle: () => {}, className: 'cl-cls' })
    expect(m.host.innerHTML).toContain('cl-cls')
  })

  it('renders custom children and merges className', async () => {
    const m = await render(
      { items, onToggle: () => {}, className: 'custom-cl' },
      '<div data-child="footer">Footer note</div>',
    )
    expect(m.host.innerHTML).toContain('data-child="footer"')
    expect(m.host.innerHTML).toContain('Footer note')
    expect(m.host.innerHTML).toContain('custom-cl')
  })
})
