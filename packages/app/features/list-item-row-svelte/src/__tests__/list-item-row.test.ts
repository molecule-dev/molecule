// @vitest-environment jsdom
/**
 * Unit tests for the Svelte `ListItemRow` — a port of
 * `@molecule/app-list-item-row-react/src/__tests__/list-item-row.test.tsx`: the
 * same behavioral assertions, rendered with a real Svelte 5 mount (jsdom) and
 * asserted on the markup the component produces. The disabled row's dimmed
 * opacity is set through the CSSOM, so jsdom serializes it with a space
 * (`opacity: 0.5`) — the same live-DOM spelling a mounted React tree produces.
 *
 * @module
 */

import {
  type ComponentProps,
  createRawSnippet,
  flushSync,
  mount,
  type Snippet,
  unmount,
} from 'svelte'
import { afterEach, describe, expect, it, vi } from 'vitest'

// A ClassMap proxy echoing each accessed member back as its token (e.g.
// `cursorPointer`), so tests can assert which cm.* class was applied without a
// real bond — the same mock the React tests use.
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

import ListItemRow from '../ListItemRow.svelte'
import ListItemRowActions from '../ListItemRowActions.svelte'
import ListItemRowBody from '../ListItemRowBody.svelte'
import ListItemRowLeading from '../ListItemRowLeading.svelte'
import ListItemRowMetadata from '../ListItemRowMetadata.svelte'
import ListItemRowSubtitle from '../ListItemRowSubtitle.svelte'
import ListItemRowTitle from '../ListItemRowTitle.svelte'

/** A snippet rendering the given markup, the way a caller fills a node prop. */
const raw = (html: string): Snippet => createRawSnippet(() => ({ render: () => html }))

const mounted: Array<() => void> = []

afterEach(() => {
  for (const unmountInstance of mounted.splice(0)) unmountInstance()
  document.body.innerHTML = ''
})

/**
 * Mounts the component into the document, kept mounted until the test ends so
 * real events work, and returns the target element holding the DOM.
 * @param props - The props to render.
 * @returns The target element.
 */
const mountRow = (props: ComponentProps<typeof ListItemRow>): HTMLElement => {
  const target = document.createElement('div')
  document.body.appendChild(target)
  const instance = mount(ListItemRow, { target, props })
  flushSync()
  mounted.push(() => unmount(instance))
  return target
}

/** The open button a mounted clickable row produced. */
const openButton = (target: HTMLElement): HTMLButtonElement => {
  const button = target.querySelector<HTMLButtonElement>('button[data-mol-id="list-item-row-open"]')
  expect(button, 'a clickable row renders the open button').not.toBeNull()
  return button as HTMLButtonElement
}

/** Renders a {@link ListItemRow} and returns the markup it produced. */
const render = (props: ComponentProps<typeof ListItemRow>): string => mountRow(props).innerHTML

/** Waits for the toggle's asynchronous save and Svelte's DOM update. */
const settle = async (): Promise<void> => {
  for (let i = 0; i < 5; i += 1) await Promise.resolve()
  flushSync()
}

describe('ListItemRow', () => {
  it('renders the title', () => {
    const markup = render({ title: 'Inbox' })
    expect(markup).toContain('Inbox')
  })

  it('renders subtitle and metadata when present and omits them otherwise', () => {
    const full = render({ title: 'T', subtitle: 'sub-x', metadata: 'meta-x' })
    expect(full).toContain('sub-x')
    expect(full).toContain('meta-x')
    const bare = render({ title: 'T' })
    expect(bare).not.toContain('sub-x')
    expect(bare).not.toContain('meta-x')
  })

  it('renders the leading and actions slots', () => {
    const markup = render({
      title: 'T',
      leading: raw('<span data-leading=""></span>'),
      actions: raw('<span data-actions=""></span>'),
    })
    expect(markup).toContain('data-leading=""')
    expect(markup).toContain('data-actions=""')
  })

  it('exposes a body button and clickable cursor only when onClick is supplied', () => {
    const clickable = render({ title: 'T', onClick: () => {} })
    expect(clickable).toContain('<button type="button"')
    expect(clickable).toContain('cursorPointer')
    const plain = render({ title: 'T' })
    expect(plain).not.toContain('<button')
    expect(plain).not.toContain('cursorPointer')
  })

  it('clicking the open button calls onClick', () => {
    const onClick = vi.fn()
    const target = mountRow({ title: 'T', onClick })
    openButton(target).dispatchEvent(new MouseEvent('click', { bubbles: true }))
    expect(onClick).toHaveBeenCalledTimes(1)
  })

  it('clicking an inner control does not call onClick', () => {
    const onClick = vi.fn()
    const target = mountRow({
      title: 'T',
      onClick,
      actions: raw('<span data-actions="">Menu</span>'),
    })
    target
      .querySelector('[data-actions]')
      ?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    expect(onClick).not.toHaveBeenCalled()
  })

  it('the open button is named by the label', () => {
    const target = mountRow({ title: 'Inbox', onClick: () => {} })
    const button = openButton(target)
    const labelId = button.getAttribute('aria-labelledby')
    expect(labelId, 'the open button names its label').not.toBeNull()
    const label = target.querySelector(`[id="${labelId}"]`)
    expect(label?.textContent).toBe('Inbox')
  })

  it('without onClick there is no open button', () => {
    const markup = render({ title: 'T' })
    expect(markup).not.toContain('<button')
    expect(markup).not.toContain('cursorPointer')
    expect(markup).not.toContain('position')
    expect(markup).not.toContain('aria-pressed')
  })

  it('a disabled clickable row renders a disabled open button', () => {
    const onClick = vi.fn()
    const target = mountRow({ title: 'T', onClick, disabled: true })
    const button = openButton(target)
    expect(button.hasAttribute('disabled')).toBe(true)
    expect(button.className).not.toContain('cursorPointer')
    const row = target.firstElementChild as HTMLElement
    expect(row.hasAttribute('tabindex')).toBe(false)
    expect(row.getAttribute('aria-disabled')).toBe('true')
    button.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    expect(onClick).not.toHaveBeenCalled()
  })

  it('reflects the selected state via aria-current', () => {
    const markup = render({ title: 'T', selected: true })
    expect(markup).toContain('aria-current="true"')
    expect(markup).not.toContain('aria-selected')
    expect(markup).not.toContain('aria-pressed')
    const clickable = render({ title: 'T', selected: true, onClick: () => {} })
    expect(clickable).toContain('aria-current="true"')
    expect(clickable).not.toContain('aria-selected')
    expect(clickable).not.toContain('aria-pressed')
    const unselected = render({ title: 'T', selected: false })
    expect(unselected).not.toContain('aria-current')
  })

  it('reflects the disabled state via aria-disabled and dimmed opacity', () => {
    const markup = render({ title: 'T', disabled: true })
    expect(markup).toContain('aria-disabled="true"')
    expect(markup).toContain('opacity: 0.5')
  })

  it('forwards className', () => {
    const markup = render({ title: 'T', className: 'lir-cls' })
    expect(markup).toContain('lir-cls')
  })

  it('renders a full-row anchor when href is supplied and omits it when disabled', () => {
    const onClick = vi.fn()
    const target = mountRow({ title: 'Project Alpha', href: '#projects-alpha', onClick })
    const link = target.querySelector<HTMLAnchorElement>('a[data-mol-id="list-item-row-open"]')
    expect(link).not.toBeNull()
    expect(link?.getAttribute('href')).toBe('#projects-alpha')
    const labelId = link?.getAttribute('aria-labelledby')
    expect(labelId).not.toBeNull()
    expect(target.querySelector(`[id="${labelId}"]`)?.textContent).toBe('Project Alpha')
    expect(target.firstElementChild?.className).toContain('position')
    link!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
    expect(onClick).toHaveBeenCalledTimes(1)

    const disabledTarget = mountRow({
      title: 'Project Alpha',
      href: '#projects-alpha',
      disabled: true,
    })
    expect(disabledTarget.querySelector('a[data-mol-id="list-item-row-open"]')).toBeNull()
    expect(disabledTarget.firstElementChild?.className).not.toContain('position')
  })

  it('composes classNames onto root, leading, title, subtitle, metadata, and actions', () => {
    const target = mountRow({
      title: 'Title text',
      subtitle: 'Sub text',
      metadata: 'Meta text',
      leading: raw('<span data-leading=""></span>'),
      actions: raw('<span data-actions=""></span>'),
      classNames: {
        root: 'cn-root',
        leading: 'cn-leading',
        title: 'cn-title',
        subtitle: 'cn-subtitle',
        metadata: 'cn-metadata',
        actions: 'cn-actions',
      },
    })
    expect(target.firstElementChild?.className).toContain('cn-root')
    expect(target.querySelector('[data-leading]')?.parentElement?.className).toContain('cn-leading')
    expect(target.querySelector('.cn-title')?.textContent).toBe('Title text')
    expect(target.querySelector('.cn-subtitle')?.textContent).toBe('Sub text')
    expect(target.querySelector('.cn-metadata')?.textContent).toBe('Meta text')
    expect(target.querySelector('[data-actions]')?.parentElement?.className).toContain('cn-actions')
  })

  it('composes children and compound sub-components without legacy wrappers', () => {
    const rowMarkup = render({
      className: 'custom-row',
      children: raw('<div data-custom="">Alpha</div>'),
    })
    expect(rowMarkup).toContain('custom-row')
    expect(rowMarkup).toContain('Alpha')

    const parts = [
      { Comp: ListItemRowLeading, cls: 'l-cls', id: 'lir-lead', text: 'Icon' },
      { Comp: ListItemRowBody, cls: 'b-cls', id: 'lir-body', text: 'Body' },
      { Comp: ListItemRowTitle, cls: 't-cls', id: 'lir-title', text: 'Alpha' },
      { Comp: ListItemRowSubtitle, cls: 's-cls', id: 'lir-sub', text: 'Edited today' },
      { Comp: ListItemRowMetadata, cls: 'm-cls', id: 'lir-meta', text: '3 members' },
      { Comp: ListItemRowActions, cls: 'a-cls', id: 'lir-act', text: 'Open' },
    ]
    for (const { Comp, cls, id, text } of parts) {
      const target = document.createElement('div')
      document.body.appendChild(target)
      const instance = mount(Comp, {
        target,
        props: { className: cls, dataMolId: id, children: text },
      })
      flushSync()
      mounted.push(() => unmount(instance))
      expect(target.innerHTML).toContain(cls)
      expect(target.innerHTML).toContain(`data-mol-id="${id}"`)
      expect(target.innerHTML).toContain(text)
    }
  })

  it('renders custom children alongside legacy props and names the open control', () => {
    const composed = mountRow({
      onClick: () => {},
      children: raw('<span>Composed Row</span>'),
    })
    const btn = openButton(composed)
    const id = btn.getAttribute('aria-labelledby')
    expect(id).not.toBeNull()
    expect(composed.firstElementChild?.getAttribute('id')).toBe(id)

    const mixed = render({
      title: 'Inbox',
      className: 'mixed-row',
      children: raw('<em>Unread</em>'),
    })
    expect(mixed).toContain('mixed-row')
    expect(mixed).toContain('Inbox')
    expect(mixed).toContain('<em>Unread</em>')
  })
})

it('turns a loaded row toggle into its own button that persists the change', async () => {
  let saved = false
  const open = vi.fn()
  const commit = vi.fn(async (desired: boolean) => (saved = desired))
  const row = () => ({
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
  const target = mountRow(row())
  const toggle = target.querySelector<HTMLButtonElement>('button[aria-pressed]')
  // Svelte's Button template keeps its own whitespace around the label node;
  // React's renders the label text alone. The label itself is the same.
  expect(toggle?.textContent?.trim()).toBe('Pin')
  toggle!.click()
  await settle()
  expect(commit).toHaveBeenCalledExactlyOnceWith(true)
  expect(open).not.toHaveBeenCalled()
  expect(toggle?.textContent?.trim()).toBe('Unpin')
  expect(mountRow(row()).querySelector('button[aria-pressed="true"]')?.textContent?.trim()).toBe(
    'Unpin',
  )
})

it('counterexample: row metadata is read-only when there is no toggle', () => {
  const target = mountRow({ title: 'Sprint plan', metadata: '4 collaborators' })
  expect(target.textContent).toContain('4 collaborators')
  expect(target.querySelector('button')).toBeNull()
})
