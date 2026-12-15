// @vitest-environment jsdom
/**
 * Unit tests for the Angular `ImageGalleryEditor` — a port of
 * `@molecule/app-image-gallery-editor-react/src/__tests__/smoke.test.ts`:
 * the same behavioral assertions, rendered with Angular's real renderer in
 * jsdom (the same `createApplication` + JIT host approach the conformance
 * kit's Angular adapter uses).
 *
 * @module
 */

import '@angular/compiler'
import {
  ChangeDetectionStrategy,
  Component,
  type ComponentRef,
  createComponent,
  type Type,
} from '@angular/core'
import { type ApplicationRef, provideZonelessChangeDetection } from '@angular/core'
import { createApplication } from '@angular/platform-browser'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { provideDomPlacement } from '@molecule/app-angular'

// A Proxy ClassMap that echoes each accessed member name back as its token, so
// tests can assert *which* cm.* member a class came from (e.g. `cm-grid`,
// `cm-trackingWide`) without naming the class of any styling library: the
// prefix keeps a member whose name is also a class (`cm-flex`) apart from it.
// It also records every token it handed out: a class in the markup that is not
// one of them was written by the component itself, which `ownClasses` finds —
// the same mock the React tests use.
const given = vi.hoisted(() => new Set<string>())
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
        const token = `cm-${String(prop)}`
        given.add(token)
        return (..._args: unknown[]) => token
      },
    }
    return new Proxy({}, handler)
  },
}))

vi.mock('@molecule/app-angular', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useTranslation: () => ({
    t: (_key: string, _values: unknown, opts?: { defaultValue?: string }) =>
      opts?.defaultValue ?? _key,
  }),
}))

// Icon stub: records the glyph name (the mocked cm values are functions, so a
// function class token is called first); ConfirmDialog stub: shows the title
// while open — the same markers the React suite's `@molecule/app-ui-react`
// stubs render. `styleText` stays the real one (it never touches the bonds).
vi.mock('@molecule/app-ui-angular', async () => {
  const core = await import('@angular/core')
  const actual = await vi.importActual<Record<string, unknown>>('@molecule/app-ui-angular')
  const IconStub = core.Component({
    changeDetection: ChangeDetectionStrategy.Eager,
    selector: 'svg[mol-icon-root]',
    standalone: true,
    inputs: ['name', 'size', 'className'],
    host: { '[attr.data-icon]': 'name', '[class]': 'classes' },
    template: '',
  })(
    class IconStub {
      /** The glyph name. */
      name!: string
      /** The caller's class token (a mocked cm token may be a function). */
      className?: unknown

      /** The class list, with a mocked function token unwrapped. */
      get classes(): string | undefined {
        if (typeof this.className === 'function') return String(this.className())
        return typeof this.className === 'string' ? this.className : undefined
      }
    },
  )
  const ConfirmDialogStub = core.Component({
    selector: 'mol-confirm-dialog',
    standalone: true,
    inputs: ['open'],
    outputs: ['close', 'confirm'],
    template: `@if (open) {<div data-confirm-dialog=""><ng-content select="[slot=title]" /></div>}`,
  })(
    class ConfirmDialogStub {
      /** Whether the dialog is open. */
      open?: boolean
      /** The close output (cancel, escape, backdrop). */
      readonly close = new core.EventEmitter<unknown>()
      /** The confirm output. */
      readonly confirm = new core.EventEmitter<unknown>()
    },
  )
  return { ...actual, Icon: IconStub, ConfirmDialog: ConfirmDialogStub }
})

const { ImageGalleryEditor } = await import('../image-gallery-editor.component.js')
const { ImageGalleryEditorStatus } = await import('../index.js')

/** A mounted spec host: its DOM, a re-render tick, and a teardown. */
interface Mounted {
  /** The host element whose children the component template produced. */
  readonly host: HTMLElement
  /** Runs change detection (zoneless signals apply on the next tick). */
  tick(): void
  /** Destroys the app and removes the host. */
  destroy(): void
}

/**
 * Mounts the editor through a JIT host template, written exactly the way an
 * Angular app would write it, with the given props.
 *
 * @param props - The props the host binds.
 * @param composed - Mount the editor with a projected status and no slot array.
 * @returns The mounted host.
 */
async function mount(props: Record<string, unknown>, composed = false): Promise<Mounted> {
  const Host = Component({
    selector: 'mol-spec-host',
    standalone: true,
    imports: [ImageGalleryEditor as Type<unknown>, ...(composed ? [ImageGalleryEditorStatus] : [])],
    changeDetection: ChangeDetectionStrategy.Eager,
    template: composed
      ? '<section mol-image-gallery-editor className="custom-gallery"><p mol-image-gallery-editor-status className="custom-status" dataMolId="save-state">Saved</p></section>'
      : `<section mol-image-gallery-editor [slots]="p['slots']" [onPickFiles]="p['onPickFiles']" [maxImages]="p['maxImages']" [header]="p['header']" [counter]="p['counter']" [dropZoneTitle]="p['dropZoneTitle']" [dropZoneHint]="p['dropZoneHint']" [confirmRemoveMessage]="p['confirmRemoveMessage']" [statusMessage]="p['statusMessage']" [emptySlotIcon]="p['emptySlotIcon']" (change)="p['onChange'] && p['onChange']($event)"></section>`,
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
    tick: () => {
      appRef.tick()
    },
    destroy: () => {
      appRef.destroy()
      host.remove()
    },
  }
}

let mounted: Mounted | null = null

afterEach(() => {
  mounted?.destroy()
  mounted = null
})

/** Renders the editor with the given props and returns the markup it produced. */
const html = async (props: Record<string, unknown>): Promise<string> => {
  mounted = await mount(props)
  return mounted.host.innerHTML
}

/** Every class token carried by a `class="…"` attribute in the markup. */
function classTokens(markup: string): string[] {
  return Array.from(markup.matchAll(/\sclass="([^"]*)"/g)).flatMap(([, value]) =>
    value.split(/\s+/),
  )
}

/**
 * The distinct class tokens the markup carries that the ClassMap never gave, in order: with the
 * echoing ClassMap every `cm.*` call comes back as a member's name, so each of these the component
 * wrote itself.
 */
function ownClasses(markup: string): string[] {
  return Array.from(new Set(classTokens(markup).filter((token) => token && !given.has(token))))
}

describe('ImageGalleryEditor', () => {
  const baseSlots: (string | null)[] = [null, 'https://img/1.png', null]

  it('keeps the default file picker when both slots and children are omitted', async () => {
    const markup = await html({})
    expect(markup).toContain('data-mol-id="image-gallery-editor-dropzone"')
    expect(markup).toContain('type="file"')
    expect(markup).not.toContain('data-mol-id="image-gallery-editor-slot-')
  })

  it('renders a styled compound child directly inside a custom gallery', async () => {
    mounted = await mount({}, true)
    const status = mounted.host.querySelector(
      'section.custom-gallery > p.custom-status.cm-textMuted[data-mol-id="save-state"]',
    )
    expect(status?.textContent).toBe('Saved')
    expect(mounted.host.querySelector('section')?.childElementCount).toBe(1)
  })

  it('module imports without throwing', async () => {
    const mod = await import('../index.js')
    expect(mod).toBeDefined()
    expect(typeof mod.ImageGalleryEditor).toBe('function')
  })

  it('hides the file input via a real display:none style, with no class of its own', async () => {
    const markup = await html({ slots: baseSlots, onChange: () => {} })
    const input = markup.match(/<input[^>]*type="file"[^>]*>/)?.[0] ?? ''
    expect(input).not.toBe('')
    // Inline display:none actually hides it out of the box (generates nothing).
    expect(input).toMatch(/style="[^"]*display:\s*none/)
    // ...and nothing the ClassMap never gave: any class the editor wrote itself
    // would show up here.
    expect(ownClasses(input)).toEqual([])
  })

  it('styles every element through cm.* tokens — no class outside the ClassMap', async () => {
    const markup = await html({
      slots: baseSlots,
      onChange: () => {},
      counter: '1 / 3',
      statusMessage: 'Uploading',
    })
    // Real cm tokens present (the mock echoes each member into `cm-<member>`).
    expect(markup).toContain('cm-surfaceSecondary')
    expect(markup).toContain('cm-grid')
    expect(markup).toContain('cm-flex')
    expect(markup).toContain('cm-trackingWide') // cm.trackingWide
    // Nothing outside the ClassMap: any class the editor (or an element it
    // renders) wrote itself would be listed here.
    expect(ownClasses(markup)).toEqual([])
  })

  it('renders real SVG Icon glyphs (upload / trash / image), not font ligatures', async () => {
    const markup = await html({ slots: ['https://img/1.png', null], onChange: () => {} })
    expect(markup).toContain('data-icon="upload"') // drop zone
    expect(markup).toContain('data-icon="trash"') // filled-slot delete affordance
    expect(markup).toContain('data-icon="image"') // empty slot (default emptySlotIcon)
  })

  it('honors a custom emptySlotIcon', async () => {
    const markup = await html({ slots: [null], onChange: () => {}, emptySlotIcon: 'star' })
    expect(markup).toContain('data-icon="star"')
  })

  it('renders header, counter and status message content', async () => {
    const markup = await html({
      slots: [null],
      onChange: () => {},
      counter: '0 / 24',
      statusMessage: 'Saved',
    })
    expect(markup).toContain('0 / 24')
    expect(markup).toContain('Saved')
    expect(markup).toContain('data-mol-id="image-gallery-editor-status"')
  })
})
