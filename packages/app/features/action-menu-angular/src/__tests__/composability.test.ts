// @vitest-environment jsdom
/**
 * Composability of the Angular `ActionMenu` — the port of
 * `@molecule/app-action-menu-react/src/__tests__/composability.test.tsx`: the
 * same test titles and assertions, mounted through Angular's real renderer (the
 * same `createApplication` + JIT host approach the conformance kit's Angular
 * adapter uses). The children are the element's projected default content.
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

// A Proxy ClassMap that echoes each accessed member name back as its token —
// the same mock the React tests use.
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
        const token = String(prop)
        return (..._args: unknown[]) => token
      },
    }
    return new Proxy({}, handler)
  },
}))

// A Button marker that shows the popover can be opened: the host IS a native
// <button> (as `button[mol-button]` is).
vi.mock('@molecule/app-ui-angular', async (importOriginal) => {
  const { Component } = await import('@angular/core')
  return {
    ...(await importOriginal<Record<string, unknown>>()),
    Button: Component({
      changeDetection: ChangeDetectionStrategy.Eager,
      selector: 'button[mol-button]',
      standalone: true,
      inputs: ['variant', 'size', 'color', 'loading', 'className', 'disabled', 'type'],
      host: { 'data-button': '' },
      template: `<ng-content></ng-content>`,
    })(
      class MockButton {
        /** Button variant. */
        variant?: string
        /** Button size. */
        size?: string
        /** Button color. */
        color?: string
        /** Whether the button is busy. */
        loading?: boolean
        /** Extra classes. */
        className?: string
        /** Whether the button is disabled. */
        disabled?: boolean
        /** The button's `type` attribute. */
        type?: string
      },
    ),
  }
})

const { ActionMenu } = await import('../action-menu.component.js')

/** A mounted spec host: its DOM, a flush and a teardown. */
interface Mounted {
  /** The host element whose children the component template produced. */
  readonly host: HTMLElement
  /** Flushes change detection (after a DOM event). */
  tick(): Promise<void>
  /** Destroys the app and removes the host. */
  destroy(): Promise<void>
}

/** A counter giving every spec host a distinct selector. */
let hostCounter = 0

/**
 * Mounts one standalone component through a JIT host template, written exactly
 * the way an Angular app would write it.
 *
 * @param template - The host template (the component element + projected content).
 * @param component - The component class under test.
 * @param props - The props object the template reads as `p['name']`.
 * @returns The mounted host.
 */
async function mount(
  template: string,
  component: Type<unknown>,
  props: Record<string, unknown> = {},
): Promise<Mounted> {
  const Host = Component({
    selector: `mol-spec-host-${hostCounter++}`,
    standalone: true,
    imports: [component],
    changeDetection: ChangeDetectionStrategy.Eager,
    template,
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
    tick: async () => {
      appRef.tick()
    },
    destroy: async () => {
      appRef.destroy()
      host.remove()
    },
  }
}

const mounted: Mounted[] = []

afterEach(async () => {
  for (const m of mounted.splice(0)) await m.destroy()
})

/**
 * Mounts an {@link ActionMenu}, with `content` projected as its children.
 *
 * @param props - Props to bind on the component.
 * @param content - The component's projected default content.
 * @returns The mounted host.
 */
async function render(props: Record<string, unknown> = {}, content = ''): Promise<Mounted> {
  const m = await mount(
    `<span mol-action-menu [items]="p['items']" [className]="p['className']">${content}</span>`,
    ActionMenu as Type<unknown>,
    props,
  )
  mounted.push(m)
  return m
}

/**
 * The child nodes of an element that render: its elements and the text that
 * says something. A framework's own anchors (comments) and its empty text
 * nodes render nothing, so they are left out.
 *
 * @param element - The element to read.
 * @returns The child nodes that render.
 */
function contentNodes(element: Element): Node[] {
  return Array.from(element.childNodes).filter(
    (node) => node.nodeType === 1 || (node.nodeType === 3 && node.textContent !== ''),
  )
}

/**
 * The tag names of the child nodes of an element that render, in order.
 *
 * @param element - The element to read.
 * @returns The tag names.
 */
const tags = (element: Element): string[] =>
  contentNodes(element).map((node) => (node as Element).tagName)

/** The menu's wrapper: the component's root element (the host). */
const wrapperOf = (m: Mounted): HTMLElement => m.host.firstElementChild as HTMLElement

/** The children as an Angular app writes them: content projected into the element. */
const CHILD = '<span data-child>Row label</span>'

const items = [{ id: 'edit', label: 'Edit' }]

describe('ActionMenu (composability)', () => {
  it('renders children inside the wrapper, after the trigger and before the menu', async () => {
    const m = await render({ items }, CHILD)
    const wrapper = wrapperOf(m)
    expect(tags(wrapper)).toEqual(['BUTTON', 'SPAN'])
    expect(wrapper.querySelector('[data-child]')?.textContent).toBe('Row label')
  })

  it('keeps children between the trigger and the menu while the menu is open', async () => {
    const m = await render({ items }, CHILD)
    const wrapper = wrapperOf(m)
    wrapper.querySelector<HTMLElement>('[data-mol-id="action-menu-trigger"]')!.click()
    await m.tick()
    expect(tags(wrapper)).toEqual(['BUTTON', 'SPAN', 'UL'])
  })

  it('adds nothing to the wrapper when no children are passed', async () => {
    const m = await render({ items })
    expect(tags(wrapperOf(m))).toEqual(['BUTTON'])
  })

  it('merges className onto the wrapper', async () => {
    const m = await render({ items, className: 'am-cls' })
    expect(wrapperOf(m).getAttribute('class')?.split(/\s+/)).toEqual(
      expect.arrayContaining(['position', 'am-cls']),
    )
  })
})
