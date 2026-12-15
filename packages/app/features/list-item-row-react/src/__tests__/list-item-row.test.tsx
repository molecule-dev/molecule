// @vitest-environment jsdom
import { act, createElement, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'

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

const {
  ListItemRow,
  ListItemRowActions,
  ListItemRowBody,
  ListItemRowLeading,
  ListItemRowMetadata,
  ListItemRowSubtitle,
  ListItemRowTitle,
} = await import('../ListItemRow.js')

const html = (el: Parameters<typeof renderToStaticMarkup>[0]): string => renderToStaticMarkup(el)

/** One mounted element: its container, and the root that unmounts it. */
interface Mounted {
  /** The container the component rendered into. */
  container: HTMLElement
  /** The React root, unmounted after the test. */
  root: Root
}

const mounted: Mounted[] = []

afterEach(() => {
  for (const m of mounted.splice(0)) act(() => m.root.unmount())
})

/**
 * Mounts the element into the document (real events work) and returns its
 * container, unmounted again after the test.
 * @param el - The element to render.
 * @returns The container holding the rendered DOM.
 */
const mountEl = (el: ReactNode) => {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  act(() => root.render(el))
  mounted.push({ container, root })
  return container
}

/** The open button a mounted clickable row produced. */
const openButton = (container: HTMLElement): HTMLButtonElement => {
  const button = container.querySelector<HTMLButtonElement>(
    'button[data-mol-id="list-item-row-open"]',
  )
  expect(button, 'a clickable row renders the open button').not.toBeNull()
  return button as HTMLButtonElement
}

describe('ListItemRow', () => {
  it('renders the title', () => {
    const markup = html(createElement(ListItemRow, { title: 'Inbox' }))
    expect(markup).toContain('Inbox')
  })

  it('renders subtitle and metadata when present and omits them otherwise', () => {
    const full = html(
      createElement(ListItemRow, { title: 'T', subtitle: 'sub-x', metadata: 'meta-x' }),
    )
    expect(full).toContain('sub-x')
    expect(full).toContain('meta-x')
    const bare = html(createElement(ListItemRow, { title: 'T' }))
    expect(bare).not.toContain('sub-x')
    expect(bare).not.toContain('meta-x')
  })

  it('renders the leading and actions slots', () => {
    const markup = html(
      createElement(ListItemRow, {
        title: 'T',
        leading: createElement('span', { 'data-leading': '' }),
        actions: createElement('span', { 'data-actions': '' }),
      }),
    )
    expect(markup).toContain('data-leading=""')
    expect(markup).toContain('data-actions=""')
  })

  it('exposes a body button and clickable cursor only when onClick is supplied', () => {
    const clickable = html(createElement(ListItemRow, { title: 'T', onClick: () => {} }))
    expect(clickable).toContain('<button type="button"')
    expect(clickable).toContain('cursorPointer')
    const plain = html(createElement(ListItemRow, { title: 'T' }))
    expect(plain).not.toContain('<button')
    expect(plain).not.toContain('cursorPointer')
  })

  it('clicking the open button calls onClick', () => {
    const onClick = vi.fn()
    const container = mountEl(createElement(ListItemRow, { title: 'T', onClick }))
    act(() => {
      openButton(container).dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    expect(onClick).toHaveBeenCalledTimes(1)
  })

  it('clicking an inner control does not call onClick', () => {
    const onClick = vi.fn()
    const container = mountEl(
      createElement(ListItemRow, {
        title: 'T',
        onClick,
        actions: createElement('span', { 'data-actions': '' }, 'Menu'),
      }),
    )
    act(() => {
      container
        .querySelector('[data-actions]')
        ?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    expect(onClick).not.toHaveBeenCalled()
  })

  it('the open button is named by the label', () => {
    const container = mountEl(createElement(ListItemRow, { title: 'Inbox', onClick: () => {} }))
    const button = openButton(container)
    const labelId = button.getAttribute('aria-labelledby')
    expect(labelId, 'the open button names its label').not.toBeNull()
    const label = container.querySelector(`[id="${labelId}"]`)
    expect(label?.textContent).toBe('Inbox')
  })

  it('without onClick there is no open button', () => {
    const markup = html(createElement(ListItemRow, { title: 'T' }))
    expect(markup).not.toContain('<button')
    expect(markup).not.toContain('cursorPointer')
    expect(markup).not.toContain('position')
    expect(markup).not.toContain('aria-pressed')
  })

  it('a disabled clickable row renders a disabled open button', () => {
    const onClick = vi.fn()
    const container = mountEl(createElement(ListItemRow, { title: 'T', onClick, disabled: true }))
    const button = openButton(container)
    expect(button.hasAttribute('disabled')).toBe(true)
    expect(button.className).not.toContain('cursorPointer')
    const row = container.firstElementChild as HTMLElement
    expect(row.hasAttribute('tabindex')).toBe(false)
    expect(row.getAttribute('aria-disabled')).toBe('true')
    act(() => {
      button.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    expect(onClick).not.toHaveBeenCalled()
  })

  it('reflects the selected state via aria-current', () => {
    const markup = html(createElement(ListItemRow, { title: 'T', selected: true }))
    expect(markup).toContain('aria-current="true"')
    expect(markup).not.toContain('aria-selected')
    expect(markup).not.toContain('aria-pressed')
    const clickable = html(
      createElement(ListItemRow, { title: 'T', selected: true, onClick: () => {} }),
    )
    expect(clickable).toContain('aria-current="true"')
    expect(clickable).not.toContain('aria-selected')
    expect(clickable).not.toContain('aria-pressed')
    const unselected = html(createElement(ListItemRow, { title: 'T', selected: false }))
    expect(unselected).not.toContain('aria-current')
  })

  it('reflects the disabled state via aria-disabled and dimmed opacity', () => {
    const markup = html(createElement(ListItemRow, { title: 'T', disabled: true }))
    expect(markup).toContain('aria-disabled="true"')
    expect(markup).toContain('opacity:0.5')
  })

  it('forwards className', () => {
    const markup = html(createElement(ListItemRow, { title: 'T', className: 'lir-cls' }))
    expect(markup).toContain('lir-cls')
  })

  it('renders a full-row anchor when href is supplied and omits it when disabled', () => {
    const onClick = vi.fn()
    const container = mountEl(
      createElement(ListItemRow, { title: 'Project Alpha', href: '#projects-alpha', onClick }),
    )
    const link = container.querySelector<HTMLAnchorElement>('a[data-mol-id="list-item-row-open"]')
    expect(link).not.toBeNull()
    expect(link?.getAttribute('href')).toBe('#projects-alpha')
    const labelId = link?.getAttribute('aria-labelledby')
    expect(labelId).not.toBeNull()
    expect(container.querySelector(`[id="${labelId}"]`)?.textContent).toBe('Project Alpha')
    expect(container.firstElementChild?.className).toContain('position')
    act(() => {
      link!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
    })
    expect(onClick).toHaveBeenCalledTimes(1)

    const disabledContainer = mountEl(
      createElement(ListItemRow, {
        title: 'Project Alpha',
        href: '#projects-alpha',
        disabled: true,
      }),
    )
    expect(disabledContainer.querySelector('a[data-mol-id="list-item-row-open"]')).toBeNull()
    expect(disabledContainer.firstElementChild?.className).not.toContain('position')
  })

  it('composes classNames onto root, leading, title, subtitle, metadata, and actions', () => {
    const container = mountEl(
      createElement(ListItemRow, {
        title: 'Title text',
        subtitle: 'Sub text',
        metadata: 'Meta text',
        leading: createElement('span', { 'data-leading': '' }),
        actions: createElement('span', { 'data-actions': '' }),
        classNames: {
          root: 'cn-root',
          leading: 'cn-leading',
          title: 'cn-title',
          subtitle: 'cn-subtitle',
          metadata: 'cn-metadata',
          actions: 'cn-actions',
        },
      }),
    )
    expect(container.firstElementChild?.className).toContain('cn-root')
    expect(container.querySelector('[data-leading]')?.parentElement?.className).toContain(
      'cn-leading',
    )
    expect(container.querySelector('.cn-title')?.textContent).toBe('Title text')
    expect(container.querySelector('.cn-subtitle')?.textContent).toBe('Sub text')
    expect(container.querySelector('.cn-metadata')?.textContent).toBe('Meta text')
    expect(container.querySelector('[data-actions]')?.parentElement?.className).toContain(
      'cn-actions',
    )
  })

  it('composes children and compound sub-components without legacy wrappers', () => {
    const markup = html(
      createElement(
        ListItemRow,
        { className: 'custom-row' },
        createElement(ListItemRowLeading, { className: 'l-cls', dataMolId: 'lir-lead' }, 'Icon'),
        createElement(
          ListItemRowBody,
          { className: 'b-cls', dataMolId: 'lir-body' },
          createElement(ListItemRowTitle, { className: 't-cls', dataMolId: 'lir-title' }, 'Alpha'),
          createElement(
            ListItemRowSubtitle,
            { className: 's-cls', dataMolId: 'lir-sub' },
            'Edited today',
          ),
          createElement(
            ListItemRowMetadata,
            { className: 'm-cls', dataMolId: 'lir-meta' },
            '3 members',
          ),
        ),
        createElement(ListItemRowActions, { className: 'a-cls', dataMolId: 'lir-act' }, 'Open'),
      ),
    )
    expect(markup).toContain('custom-row')
    expect(markup).toContain('l-cls')
    expect(markup).toContain('data-mol-id="lir-lead"')
    expect(markup).toContain('b-cls')
    expect(markup).toContain('t-cls')
    expect(markup).toContain('Alpha')
    expect(markup).toContain('s-cls')
    expect(markup).toContain('Edited today')
    expect(markup).toContain('m-cls')
    expect(markup).toContain('3 members')
    expect(markup).toContain('a-cls')
    expect(markup).toContain('Open')
  })

  it('renders custom children alongside legacy props and names the open control', () => {
    const composed = mountEl(
      createElement(
        ListItemRow,
        { onClick: () => {} },
        createElement(ListItemRowTitle, null, 'Composed Row'),
      ),
    )
    const btn = openButton(composed)
    const id = btn.getAttribute('aria-labelledby')
    expect(id).not.toBeNull()
    expect(composed.firstElementChild?.getAttribute('id')).toBe(id)

    const mixed = html(
      createElement(
        ListItemRow,
        { title: 'Inbox', className: 'mixed-row' },
        createElement('em', null, 'Unread'),
      ),
    )
    expect(mixed).toContain('mixed-row')
    expect(mixed).toContain('Inbox')
    expect(mixed).toContain('<em>Unread</em>')
  })
})

it('turns a loaded row toggle into its own button that persists the change', async () => {
  let saved = false
  const open = vi.fn()
  const commit = vi.fn(async (desired: boolean) => (saved = desired))
  const row = () =>
    createElement(ListItemRow, {
      title: 'Sprint plan',
      metadata: '4 collaborators',
      onClick: open,
      toggle: {
        value: saved,
        commit,
        activeLabel: 'Unpin',
        inactiveLabel: 'Pin',
      },
    })
  const host = mountEl(row())
  const toggle = host.querySelector<HTMLButtonElement>('button[aria-pressed]')
  expect(toggle?.textContent).toBe('Pin')
  await act(async () => toggle!.click())
  expect(commit).toHaveBeenCalledExactlyOnceWith(true)
  expect(open).not.toHaveBeenCalled()
  expect(toggle?.textContent).toBe('Unpin')
  expect(mountEl(row()).querySelector('button[aria-pressed="true"]')?.textContent).toBe('Unpin')
})

it('counterexample: row metadata is read-only when there is no toggle', () => {
  const host = mountEl(
    createElement(ListItemRow, { title: 'Sprint plan', metadata: '4 collaborators' }),
  )
  expect(host.textContent).toContain('4 collaborators')
  expect(host.querySelector('button')).toBeNull()
})
