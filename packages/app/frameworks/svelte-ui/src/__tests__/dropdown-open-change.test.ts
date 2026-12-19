// @vitest-environment jsdom
/**
 * `Dropdown`'s `onOpenChange` contract with an owner that follows it (the
 * usual controlled wiring, `open={open} onOpenChange={setOpen}`): the menu
 * reports a change only when one happens (a toggle, a selection, Escape, a
 * route change), so an owner that follows every report keeps the menu open
 * until something closes it.
 *
 * Port of `@molecule/app-ui-react/src/__tests__/dropdown-open-change.test.tsx`.
 *
 * @module
 */
import { type Writable, writable } from 'svelte/store'
import { afterEach, describe, expect, it, vi } from 'vitest'

/** The route location shape the mocked `useLocation` exposes. */
interface RouteLocation {
  pathname: string
  search: string
}

/** The mutable location the mocked `useLocation` returns; tests advance it. */
let routeStore: Writable<RouteLocation>

vi.mock('@molecule/app-svelte', async (importOriginal) => {
  const { writable } = await import('svelte/store')
  routeStore = writable<RouteLocation>({ pathname: '/', search: '' })
  return {
    ...(await importOriginal<Record<string, unknown>>()),
    useLocation: () => routeStore,
  }
})

vi.mock('@molecule/app-ui', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getClassMap: () =>
    new Proxy(
      {},
      {
        get(_target, prop) {
          if (prop === 'cn') {
            return (...classes: unknown[]) =>
              classes.filter((c) => typeof c === 'string' && c.length > 0).join(' ')
          }
          const token = String(prop)
          return (..._args: unknown[]) => token
        },
      },
    ),
}))

import { fireEvent, screen } from '@testing-library/dom'
import { type ComponentProps, flushSync, mount, tick, unmount } from 'svelte'

const { default: DropdownOwnerHost } = await import('./DropdownOwnerHost.svelte')

const ITEMS = [
  { label: 'Profile', value: 'profile' },
  { label: 'Settings', value: 'settings' },
]

const mounted: Array<ReturnType<typeof mount>> = []
const hosts: HTMLElement[] = []

afterEach(() => {
  for (const instance of mounted.splice(0)) unmount(instance)
  for (const host of hosts.splice(0)) host.remove()
  document.body.innerHTML = ''
  routeStore.set({ pathname: '/', search: '' })
})

/**
 * Mounts the owner host and waits for the Dropdown's mount effects.
 *
 * @param props - The host props.
 * @returns The mount host.
 */
async function renderOwner(props: ComponentProps<typeof DropdownOwnerHost>): Promise<HTMLElement> {
  const host = document.createElement('div')
  document.body.appendChild(host)
  hosts.push(host)
  mounted.push(mount(DropdownOwnerHost, { target: host, props }))
  flushSync()
  await tick()
  return host
}

describe('Dropdown onOpenChange with an owner that follows it', () => {
  it('keeps a menu mounted open open, and reports nothing on mount', async () => {
    const onReport = vi.fn()
    const open = writable(true)
    await renderOwner({
      open,
      items: ITEMS,
      onOpenChange: (next: boolean) => {
        onReport(next)
        open.set(next)
      },
    })

    expect(screen.getByRole('menu')).toBeDefined()
    expect(onReport).not.toHaveBeenCalled()
  })

  it('keeps a menu opened by the trigger open', async () => {
    const onReport = vi.fn()
    const open = writable(false)
    await renderOwner({
      open,
      items: ITEMS,
      onOpenChange: (next: boolean) => {
        onReport(next)
        open.set(next)
      },
    })

    fireEvent.click(screen.getByRole('button', { name: 'Options' }))
    flushSync()

    expect(screen.getByRole('menu')).toBeDefined()
    expect(onReport.mock.calls).toEqual([[true]])
  })

  it('closes through onOpenChange when the route changes', async () => {
    const onReport = vi.fn()
    const open = writable(false)
    await renderOwner({
      open,
      items: ITEMS,
      onOpenChange: (next: boolean) => {
        onReport(next)
        open.set(next)
      },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Options' }))
    flushSync()

    routeStore.set({ pathname: '/settings', search: '' })
    await tick()
    flushSync()

    expect(screen.queryByRole('menu')).toBeNull()
    expect(onReport.mock.calls).toEqual([[true], [false]])
  })
})

describe('uncontrolled Dropdown onOpenChange', () => {
  it('reports nothing on mount, then each toggle and the route-change close', async () => {
    const onOpenChange = vi.fn()
    await renderOwner({ items: ITEMS, onOpenChange })
    expect(onOpenChange).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: 'Options' }))
    flushSync()
    expect(screen.getByRole('menu')).toBeDefined()

    routeStore.set({ pathname: '/', search: '?tab=2' })
    await tick()
    flushSync()

    expect(screen.queryByRole('menu')).toBeNull()
    expect(onOpenChange.mock.calls).toEqual([[true], [false]])
  })

  it('measures anchored menu position synchronously on open without waiting for requestAnimationFrame', async () => {
    const raf = vi.spyOn(window, 'requestAnimationFrame').mockImplementation(() => 0)
    try {
      await renderOwner({ items: ITEMS })
      const trigger = screen.getByRole('button', { name: 'Options' })
      vi.spyOn(trigger, 'getBoundingClientRect').mockReturnValue({
        top: 10,
        bottom: 50,
        left: 16,
        right: 116,
        width: 100,
        height: 40,
        x: 16,
        y: 10,
        toJSON: () => ({}),
      })
      const seenAtAppend: { visibility: string; state: string | null }[] = []
      const origBefore = CharacterData.prototype.before
      const beforeSpy = vi.spyOn(CharacterData.prototype, 'before').mockImplementation(function (
        this: CharacterData,
        ...nodes: (Node | string)[]
      ) {
        if (this.parentNode === document.body) {
          for (const node of nodes) {
            if (typeof node === 'string') continue
            const menuEl =
              node instanceof HTMLElement && node.getAttribute('role') === 'menu'
                ? node
                : node instanceof DocumentFragment
                  ? node.querySelector<HTMLElement>('[role="menu"]')
                  : null
            if (menuEl) {
              seenAtAppend.push({
                visibility: menuEl.style.visibility,
                state: menuEl.getAttribute('data-state'),
              })
            }
          }
        }
        return origBefore.apply(this, nodes)
      })
      try {
        fireEvent.click(trigger)
        flushSync()
      } finally {
        beforeSpy.mockRestore()
      }
      expect(seenAtAppend).toEqual([{ visibility: 'hidden', state: null }])
      const menu = screen.getByRole('menu')
      expect(menu.style.top).toBe('54px')
      expect(menu.style.left).toBe('16px')
      expect(menu.style.visibility).toBe('')
      expect(menu.style.transformOrigin).toBe('left top')
      expect(menu.getAttribute('data-state')).toBe('open')
    } finally {
      raf.mockRestore()
    }
  })
})
