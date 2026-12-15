// @vitest-environment jsdom
/**
 * Unit tests of `ImageGallery` — the port of
 * `@molecule/app-image-gallery-react`'s own suite. The React suite renders the
 * component with mocked UI dependencies and asserts the markup; this port
 * mounts the same mocked tree through Angular's real renderer (the same
 * `createApplication` + JIT host approach the conformance kit's Angular
 * adapter uses) and asserts the same markup strings.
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
  type Type,
} from '@angular/core'
import { createApplication } from '@angular/platform-browser'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { provideDomPlacement } from '@molecule/app-angular'

// A Proxy ClassMap that echoes each accessed member name back as its token, so
// tests can assert *which* cm.* member a class came from (e.g. `cm-stack`,
// `cm-grid`) without naming the class of any styling library: the prefix keeps
// a member whose name is also a class (`cm-flex`) apart from it — the same mock
// the React package's own tests use. It also records every token it handed out:
// a class in the markup that is not one of them was written by the component
// itself. `grid` echoes the resolved column count (`cm-grid-cols-N`), the way
// the real bond's `grid` resolver reads `cols`.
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
        if (prop === 'grid') {
          return (opts?: { cols?: number }) => `cm-grid-cols-${opts?.cols ?? 1}`
        }
        const token = `cm-${String(prop)}`
        given.add(token)
        return (..._args: unknown[]) => token
      },
    }
    return new Proxy({}, handler)
  },
}))

const { ImageGallery } = await import('../image-gallery.component.js')

/** A mounted spec host: its DOM and a teardown. */
interface Mounted {
  /** The host element the component template rendered into. */
  readonly host: HTMLElement
  /** Destroys the app and removes the host. */
  destroy(): Promise<void>
}

/**
 * Mounts the gallery through a JIT host template, written exactly the way an
 * Angular app writes it.
 *
 * @param props - The props the template binds as `p['name']`.
 * @param children - Optional projected content.
 * @returns The mounted host.
 */
async function mount(props: Record<string, unknown>, children = ''): Promise<Mounted> {
  const Host = Component({
    selector: 'mol-spec-host',
    standalone: true,
    imports: [ImageGallery as Type<unknown>],
    changeDetection: ChangeDetectionStrategy.Eager,
    template: `<mol-image-gallery
      [images]="p['images']"
      [selectedIndex]="p['selectedIndex']"
      [maxThumbnails]="p['maxThumbnails']"
      [alts]="p['alts']"
      [className]="p['className']"
    >${children}</mol-image-gallery>`,
  })(
    class SpecHost {
      /** The props the template binds. */
      p: Record<string, unknown> = props
    },
  )
  const appRef: ApplicationRef = await createApplication({
    providers: [provideZonelessChangeDetection(), provideDomPlacement()],
  })
  const ref: ComponentRef<unknown> = createComponent(Host, {
    environmentInjector: appRef.injector,
  })
  const host = ref.location.nativeElement as HTMLElement
  document.body.appendChild(host)
  appRef.attachView(ref.hostView)
  appRef.tick()
  return {
    host,
    destroy: async () => {
      appRef.destroy()
      host.remove()
    },
  }
}

const mounted: Mounted[] = []

afterEach(async () => {
  for (const m of mounted.splice(0)) await m.destroy()
  document.body.innerHTML = ''
})

/**
 * Mounts the gallery and returns the markup it produced.
 *
 * @param props - The gallery props.
 * @param children - Optional projected content.
 * @returns The consumer element's markup (the gallery renders beside its own
 *   element, which leaves the page).
 */
const render = async (props: Record<string, unknown>, children = ''): Promise<string> => {
  const m = await mount(props, children)
  mounted.push(m)
  return m.host.innerHTML
}

const images = ['/a.jpg', '/b.jpg', '/c.jpg', '/d.jpg', '/e.jpg', '/f.jpg']

/**
 * Mounts the gallery between two fixed siblings, the way a consumer list
 * would, and returns a setter for its images.
 *
 * @param initial - The initial image list.
 * @returns The mounted host and a setter that re-renders with a new list.
 */
async function renderInList(initial: string[]): Promise<Mounted & { set(next: string[]): void }> {
  const Host = Component({
    selector: 'mol-spec-list-host',
    standalone: true,
    imports: [ImageGallery as Type<unknown>],
    changeDetection: ChangeDetectionStrategy.Eager,
    template: `<i>a</i><mol-image-gallery [images]="p['images']"></mol-image-gallery><i>b</i>`,
  })(
    class SpecListHost {
      /** The props the template binds. */
      p: Record<string, unknown> = { images: initial }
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
  const entry: Mounted = {
    host,
    destroy: async () => {
      ref.destroy()
      host.remove()
      await appRef.destroy()
    },
  }
  mounted.push(entry)
  return {
    ...entry,
    set: (next) => {
      ref.instance.p = { ...ref.instance.p, images: next }
      ref.changeDetectorRef.markForCheck()
      appRef.tick()
    },
  }
}

describe('ImageGallery', () => {
  it('renders nothing when there are no images', async () => {
    // React renders the empty string; Angular leaves its block anchors (and the
    // absent gallery element's placeholder comment), so comments are dropped
    // before comparing.
    expect((await render({ images: [] })).replace(/<!--[\s\S]*?-->/g, '').trim()).toBe('')
  })

  it('renders the main image (first by default)', async () => {
    const markup = await render({ images: ['/only.jpg'] })
    expect(markup).toContain('src="/only.jpg"')
  })

  it('renders thumbnails when there is more than one image', async () => {
    const markup = await render({ images: images.slice(0, 3) })
    expect(markup.match(/<button/g) ?? []).toHaveLength(3)
  })

  it('marks the selected thumbnail with aria-current', async () => {
    const markup = await render({ images: images.slice(0, 3) })
    expect(markup.match(/aria-current="true"/g) ?? []).toHaveLength(1)
  })

  it('summarises images beyond maxThumbnails as a "+N" chip', async () => {
    const markup = await render({ images, maxThumbnails: 4 })
    expect(markup).toContain('+2')
  })

  it('renders every thumbnail when maxThumbnails is greater than 4', async () => {
    // The old `cols: maxThumbnails as 4` cast lied about the column count and
    // broke the grid past 4. All six thumbnails must still render as buttons.
    const markup = await render({ images, maxThumbnails: 6 })
    expect(markup.match(/<button/g) ?? []).toHaveLength(6)
    expect(markup).toContain('cm-grid-cols-6')
  })

  it('emits the 4-column grid token for the default maxThumbnails', async () => {
    const markup = await render({ images: images.slice(0, 4) })
    expect(markup).toContain('cm-grid-cols-4')
  })

  it('clamps an unsupported column count to a supported one (never 8 columns)', async () => {
    const many = Array.from({ length: 8 }, (_v, i) => `/img-${i}.jpg`)
    const markup = await render({ images: many, maxThumbnails: 8 })
    // 8 is not a ClassMap grid column count → snapped down to the supported 6.
    expect(markup).toContain('cm-grid-cols-6')
    expect(markup).not.toContain('cm-grid-cols-8')
    // All eight thumbnails still render (they wrap onto a second row).
    expect(markup.match(/<button/g) ?? []).toHaveLength(8)
  })

  it('snaps a very large column count to the top supported value (12 columns)', async () => {
    const many = Array.from({ length: 20 }, (_v, i) => `/img-${i}.jpg`)
    const markup = await render({ images: many, maxThumbnails: 20 })
    expect(markup).toContain('cm-grid-cols-12')
    expect(markup.match(/<button/g) ?? []).toHaveLength(20)
  })

  it('honours a controlled selectedIndex', async () => {
    const markup = await render({ images: images.slice(0, 3), selectedIndex: 2 })
    // main image becomes the third one
    expect(markup).toContain('src="/c.jpg"')
  })

  it('uses supplied alt text, falling back to "Image N"', async () => {
    const markup = await render({ images: ['/a.jpg'], alts: ['A scenic photo'] })
    expect(markup).toContain('alt="A scenic photo"')
    const fallback = await render({ images: ['/a.jpg'] })
    expect(fallback).toContain('alt="Image 1"')
  })

  it('forwards className', async () => {
    const markup = await render({ images: ['/a.jpg'], className: 'ig-cls' })
    expect(markup).toContain('ig-cls')
  })

  it('renders children inside the gallery', async () => {
    const markup = await render({ images: ['/a.jpg'] }, '<span data-child>Caption</span>')
    expect(markup).toContain('data-child=""')
    expect(markup).toContain('Caption')
  })

  it("renders React's elements with no host or capture element of its own", async () => {
    const m = await renderInList([])
    const children = (): string[] =>
      Array.from(m.host.children).map((child) => child.tagName.toLowerCase())
    expect(children()).toEqual(['i', 'i'])
    m.set(['/a.jpg', '/b.jpg'])
    expect(children()).toEqual(['i', 'div', 'i'])
  })
})
