// @vitest-environment jsdom
/**
 * Composability of `<ActionMenu>`: its `children` render inside the wrapper,
 * after the trigger and before the popover, and `className` merges onto the
 * wrapper. The counterparts (`-vue`, `-solid`, `-svelte`, `-angular`) run the
 * same test titles against their own components.
 *
 * @module
 */
import { cleanup, fireEvent, render } from '@testing-library/react'
import type { ReactNode } from 'react'
import { createElement } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'

// A Proxy ClassMap that echoes each accessed member name back as its token, so
// tests can assert *which* cm.* member a class came from without depending on
// the Tailwind bond's concrete strings — the same mock the package's other
// tests use.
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

// Mock Button forwards onClick (so the popover can be opened) and every
// pass-through attribute (aria-*, data-mol-id) onto a native <button>.
vi.mock('@molecule/app-ui-react', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  Button: ({
    children,
    onClick,
    ['aria-label']: ariaLabel,
    ['aria-haspopup']: ariaHaspopup,
    ['aria-expanded']: ariaExpanded,
    ['data-mol-id']: dataMolId,
  }: {
    children?: ReactNode
    onClick?: () => void
    'aria-label'?: string
    'aria-haspopup'?: string
    'aria-expanded'?: boolean
    'data-mol-id'?: string
  }) =>
    createElement(
      'button',
      {
        onClick,
        'aria-label': ariaLabel,
        'aria-haspopup': ariaHaspopup,
        'aria-expanded': ariaExpanded,
        'data-mol-id': dataMolId,
      },
      children,
    ),
}))

import type { ActionMenuProps } from '../ActionMenu.js'

const { ActionMenu } = await import('../ActionMenu.js')

afterEach(() => cleanup())

const items = [{ id: 'edit', label: 'Edit' }]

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
 * Mounts the menu and returns its wrapper (the component's root element).
 *
 * @param props - The menu's props.
 * @param children - The menu's children.
 * @returns The wrapper element.
 */
function mount(props: ActionMenuProps, children?: ReactNode): HTMLElement {
  const { container } = render(createElement(ActionMenu, props, children))
  return container.firstElementChild as HTMLElement
}

describe('ActionMenu (composability)', () => {
  it('renders children inside the wrapper, after the trigger and before the menu', () => {
    const wrapper = mount({ items }, createElement('span', { 'data-child': '' }, 'Row label'))
    expect(tags(wrapper)).toEqual(['BUTTON', 'SPAN'])
    expect(wrapper.querySelector('[data-child]')?.textContent).toBe('Row label')
  })

  it('keeps children between the trigger and the menu while the menu is open', () => {
    const wrapper = mount({ items }, createElement('span', { 'data-child': '' }))
    fireEvent.click(wrapper.querySelector('[data-mol-id="action-menu-trigger"]')!)
    expect(tags(wrapper)).toEqual(['BUTTON', 'SPAN', 'UL'])
  })

  it('adds nothing to the wrapper when no children are passed', () => {
    expect(tags(mount({ items }))).toEqual(['BUTTON'])
  })

  it('merges className onto the wrapper', () => {
    const wrapper = mount({ items, className: 'am-cls' })
    expect(wrapper.getAttribute('class')?.split(/\s+/)).toEqual(
      expect.arrayContaining(['position', 'am-cls']),
    )
  })
})
