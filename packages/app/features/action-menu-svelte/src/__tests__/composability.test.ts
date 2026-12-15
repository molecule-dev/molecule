// @vitest-environment jsdom
/**
 * Composability of the Svelte `ActionMenu` — the port of
 * `@molecule/app-action-menu-react/src/__tests__/composability.test.tsx`: the
 * same test titles and assertions, rendered with a real Svelte mount in jsdom.
 *
 * @module
 */
import '@molecule/app-framework-conformance/ui/setup'
import { createRawSnippet, flushSync, mount, type Snippet, unmount } from 'svelte'
import { afterEach, describe, expect, it, vi } from 'vitest'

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

import ActionMenu from '../ActionMenu.svelte'
import type { ActionMenuProps } from '../types.js'

/** A snippet rendering the given markup, the way a caller writes children. */
const raw = (html: string): Snippet => createRawSnippet(() => ({ render: () => html }))

/** A mounted menu: its host element and a teardown. */
interface Mounted {
  host: HTMLElement
  destroy(): Promise<void>
}

const mounted: Mounted[] = []

afterEach(async () => {
  for (const m of mounted.splice(0)) await m.destroy()
})

/**
 * Mounts an {@link ActionMenu} into a fresh host element.
 *
 * @param props - Props to pass to the component.
 * @returns The mounted host.
 */
function render(props: ActionMenuProps): Mounted {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const instance = mount(ActionMenu, { target: host, props })
  flushSync()
  const entry = {
    host,
    destroy: async () => {
      await unmount(instance)
      host.remove()
    },
  }
  mounted.push(entry)
  return entry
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

/** The menu's wrapper: the component's root element. */
const wrapperOf = (host: HTMLElement): HTMLElement => host.firstElementChild as HTMLElement

const items = [{ id: 'edit', label: 'Edit' }]

describe('ActionMenu (composability)', () => {
  it('renders children inside the wrapper, after the trigger and before the menu', () => {
    const { host } = render({ items, children: raw('<span data-child>Row label</span>') })
    const wrapper = wrapperOf(host)
    expect(tags(wrapper)).toEqual(['BUTTON', 'SPAN'])
    expect(wrapper.querySelector('[data-child]')?.textContent).toBe('Row label')
  })

  it('keeps children between the trigger and the menu while the menu is open', () => {
    const { host } = render({ items, children: raw('<span data-child>Row label</span>') })
    const wrapper = wrapperOf(host)
    wrapper.querySelector<HTMLElement>('[data-mol-id="action-menu-trigger"]')!.click()
    flushSync()
    expect(tags(wrapper)).toEqual(['BUTTON', 'SPAN', 'UL'])
  })

  it('adds nothing to the wrapper when no children are passed', () => {
    const { host } = render({ items })
    expect(tags(wrapperOf(host))).toEqual(['BUTTON'])
  })

  it('merges className onto the wrapper', () => {
    const { host } = render({ items, className: 'am-cls' })
    expect(wrapperOf(host).getAttribute('class')?.split(/\s+/)).toEqual(
      expect.arrayContaining(['position', 'am-cls']),
    )
  })

  it('renders plain text passed as children', () => {
    const { host } = render({ items, children: 'Row label' })
    const wrapper = wrapperOf(host)
    expect(Array.from(wrapper.children).map((el) => el.tagName)).toEqual(['BUTTON'])
    expect(contentNodes(wrapper)[1]?.textContent).toBe('Row label')
  })
})
