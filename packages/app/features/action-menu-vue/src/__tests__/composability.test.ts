// @vitest-environment jsdom
/**
 * Composability of the Vue `ActionMenu` — the port of
 * `@molecule/app-action-menu-react/src/__tests__/composability.test.tsx`: the
 * same test titles and assertions, rendered with Vue in jsdom.
 *
 * @module
 */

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

// A Button marker that shows the popover can be opened: it forwards the click
// and every pass-through attribute onto a native <button>.
vi.mock('@molecule/app-ui-vue', async (importOriginal) => {
  const { defineComponent, h } = await import('vue')
  return {
    ...(await importOriginal<Record<string, unknown>>()),
    Button: defineComponent({
      name: 'Button',
      inheritAttrs: false,
      emits: ['click'],
      setup(_props, { attrs, slots, emit }) {
        return () =>
          h(
            'button',
            {
              onClick: (event: MouseEvent) => emit('click', event),
              'aria-label': attrs['aria-label'],
              'aria-haspopup': attrs['aria-haspopup'],
              'aria-expanded': attrs['aria-expanded'],
              'data-mol-id': attrs['data-mol-id'],
            },
            slots.default?.(),
          )
      },
    }),
  }
})

import { createApp, defineComponent, h, nextTick, type VNodeChild } from 'vue'

import { ActionMenu } from '../ActionMenu.js'
import type { ActionMenuProps } from '../types.js'

/** A mounted menu: its host element and a teardown. */
interface Mounted {
  host: HTMLElement
  unmount(): void
}

const mounted: Mounted[] = []

afterEach(() => {
  for (const m of mounted.splice(0)) m.unmount()
})

/**
 * Renders an {@link ActionMenu}.
 *
 * @param props - Props to pass to `<ActionMenu>`.
 * @param slots - Named slots (the default slot carries the children).
 * @returns The mounted host.
 */
function render(props: ActionMenuProps, slots?: Record<string, () => VNodeChild[]>): Mounted {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const app = createApp(defineComponent({ render: () => h(ActionMenu, props, slots) }))
  app.mount(host)
  const entry = {
    host,
    unmount: () => {
      app.unmount()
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

/** A child node the way a caller writes it: a `<span data-child>`. */
const child = (text?: string): VNodeChild => h('span', { 'data-child': '' }, text)

const items = [{ id: 'edit', label: 'Edit' }]

describe('ActionMenu (composability)', () => {
  it('renders children inside the wrapper, after the trigger and before the menu', () => {
    const { host } = render({ items }, { default: () => [child('Row label')] })
    const wrapper = wrapperOf(host)
    expect(tags(wrapper)).toEqual(['BUTTON', 'SPAN'])
    expect(wrapper.querySelector('[data-child]')?.textContent).toBe('Row label')
  })

  it('keeps children between the trigger and the menu while the menu is open', async () => {
    const { host } = render({ items }, { default: () => [child()] })
    const wrapper = wrapperOf(host)
    wrapper.querySelector<HTMLElement>('[data-mol-id="action-menu-trigger"]')!.click()
    await nextTick()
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

  it('renders the children prop when no default slot is passed', () => {
    const { host } = render({ items, children: child('Row label') })
    const wrapper = wrapperOf(host)
    expect(tags(wrapper)).toEqual(['BUTTON', 'SPAN'])
    expect(wrapper.querySelector('[data-child]')?.textContent).toBe('Row label')
  })
})
