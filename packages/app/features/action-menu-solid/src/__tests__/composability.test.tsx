// @vitest-environment jsdom
/**
 * Composability of the Solid `ActionMenu` — the port of
 * `@molecule/app-action-menu-react/src/__tests__/composability.test.tsx`: the
 * same test titles and assertions, rendered with Solid in jsdom.
 *
 * @module
 */

import type { JSX } from 'solid-js'
import { render } from 'solid-js/web'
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
vi.mock('@molecule/app-ui-solid', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  Button: (props: {
    children?: JSX.Element
    onClick?: () => void
    'aria-label'?: string
    'aria-haspopup'?: JSX.ButtonHTMLAttributes<HTMLButtonElement>['aria-haspopup']
    'aria-expanded'?: boolean
    'data-mol-id'?: string
  }) => (
    <button
      onClick={() => props.onClick?.()}
      aria-label={props['aria-label']}
      aria-haspopup={props['aria-haspopup']}
      aria-expanded={props['aria-expanded']}
      data-mol-id={props['data-mol-id']}
    >
      {props.children}
    </button>
  ),
}))

const { ActionMenu } = await import('../ActionMenu.jsx')

const disposers: Array<() => void> = []

afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose()
  document.body.innerHTML = ''
})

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

/**
 * Mounts a view with Solid's browser renderer and returns the component's
 * wrapper (its root element).
 *
 * @param view - The view to mount.
 * @returns The wrapper element.
 */
function mount(view: () => JSX.Element): HTMLElement {
  const container = document.createElement('div')
  document.body.appendChild(container)
  disposers.push(render(view, container))
  return container.firstElementChild as HTMLElement
}

const items = [{ id: 'edit', label: 'Edit' }]

describe('ActionMenu (composability)', () => {
  it('renders children inside the wrapper, after the trigger and before the menu', () => {
    const wrapper = mount(() => (
      <ActionMenu items={items}>
        <span data-child="">Row label</span>
      </ActionMenu>
    ))
    expect(tags(wrapper)).toEqual(['BUTTON', 'SPAN'])
    expect(wrapper.querySelector('[data-child]')?.textContent).toBe('Row label')
  })

  it('keeps children between the trigger and the menu while the menu is open', () => {
    const wrapper = mount(() => (
      <ActionMenu items={items}>
        <span data-child="">Row label</span>
      </ActionMenu>
    ))
    wrapper.querySelector<HTMLElement>('[data-mol-id="action-menu-trigger"]')!.click()
    expect(tags(wrapper)).toEqual(['BUTTON', 'SPAN', 'UL'])
  })

  it('adds nothing to the wrapper when no children are passed', () => {
    const wrapper = mount(() => <ActionMenu items={items} />)
    expect(tags(wrapper)).toEqual(['BUTTON'])
  })

  it('merges className onto the wrapper', () => {
    const wrapper = mount(() => <ActionMenu items={items} className="am-cls" />)
    expect(wrapper.getAttribute('class')?.split(/\s+/)).toEqual(
      expect.arrayContaining(['position', 'am-cls']),
    )
  })
})
