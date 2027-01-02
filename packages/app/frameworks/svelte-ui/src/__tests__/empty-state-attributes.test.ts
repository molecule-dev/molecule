// @vitest-environment jsdom
import { getByRole } from '@testing-library/dom'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('@molecule/app-ui', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getClassMap: () => ({
    cn: (...cls: unknown[]) => cls.filter((c) => typeof c === 'string' && c.length > 0).join(' '),
    button: () => 'button',
    formError: 'form-error',
    emptyState: 'empty-state',
    emptyStateIcon: 'empty-state-icon',
    emptyStateTitle: 'empty-state-title',
    emptyStateDescription: 'empty-state-description',
    emptyStateAction: 'empty-state-action',
  }),
}))

vi.mock('@molecule/app-svelte', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useTranslation: () => ({
    t: (_key: string, _values: unknown, opts?: { defaultValue?: string }) =>
      opts?.defaultValue ?? _key,
  }),
}))

import { flushSync, mount, unmount } from 'svelte'

const { default: ConfirmButton } = await import('../components/ConfirmButton.svelte')
const { default: EmptyState } = await import('../components/EmptyState.svelte')

const mounted: Array<ReturnType<typeof mount>> = []
const hosts: HTMLElement[] = []

afterEach(() => {
  for (const instance of mounted.splice(0)) unmount(instance)
  for (const host of hosts.splice(0)) host.remove()
  document.body.innerHTML = ''
})

describe('EmptyState root attributes and destructive delete lifecycle', () => {
  it('forwards root data-*, aria-*, id, role, and ref while keeping h2 heading semantics', () => {
    const host = document.createElement('div')
    document.body.appendChild(host)
    hosts.push(host)
    const props = {
      ref: null as HTMLDivElement | null,
      title: 'No projects yet',
      description: 'Create one to begin.',
      id: 'projects-empty-state',
      role: 'status',
      'aria-label': 'Empty projects list',
      'data-mol-id': 'projects-empty',
      'data-testid': 'empty-root',
      'data-section': 'catalog',
      disabled: true,
    }
    mounted.push(mount(EmptyState, { target: host, props }))
    flushSync()

    const root = host.firstElementChild as HTMLDivElement
    expect(root.id).toBe('projects-empty-state')
    expect(root.getAttribute('role')).toBe('status')
    expect(root.getAttribute('aria-label')).toBe('Empty projects list')
    expect(root.getAttribute('data-mol-id')).toBe('projects-empty')
    expect(root.getAttribute('data-testid')).toBe('empty-root')
    expect(root.getAttribute('data-section')).toBe('catalog')
    expect(root.hasAttribute('disabled')).toBe(false)
    expect(getByRole(host, 'heading', { level: 2 }).textContent).toBe('No projects yet')
  })

  it('preserves explicit automationId and testId precedence over raw data-mol-id and data-testid', () => {
    const host = document.createElement('div')
    document.body.appendChild(host)
    hosts.push(host)
    mounted.push(
      mount(EmptyState, {
        target: host,
        props: {
          title: 'No invoices',
          automationId: 'explicit-mol-id',
          'data-mol-id': 'raw-mol-id',
          testId: 'explicit-test-id',
          'data-testid': 'raw-test-id',
        },
      }),
    )
    flushSync()

    const root = host.firstElementChild as HTMLDivElement
    expect(root.getAttribute('data-mol-id')).toBe('explicit-mol-id')
    expect(root.getAttribute('data-testid')).toBe('explicit-test-id')
  })

  it('transitions from a multi-item list to settled remaining items and then EmptyState across destructive deletes and reload', async () => {
    let persisted = [
      { id: 'item-1', name: 'Alpha' },
      { id: 'item-2', name: 'Beta' },
    ]
    const deleteOnServer = async (id: string): Promise<void> => {
      await Promise.resolve()
      persisted = persisted.filter((entry) => entry.id !== id)
    }

    const mountScreen = (target: HTMLElement) => {
      const localMounted: Array<ReturnType<typeof mount>> = []
      const renderView = () => {
        for (const inst of localMounted.splice(0)) unmount(inst)
        target.innerHTML = ''
        if (persisted.length === 0) {
          localMounted.push(
            mount(EmptyState, {
              target,
              props: {
                'data-mol-id': 'collection-empty',
                title: 'No items remaining',
                description: 'Add a new record.',
              },
            }),
          )
          flushSync()
          return
        }
        const ul = document.createElement('ul')
        ul.setAttribute('data-mol-id', 'collection-list')
        for (const item of persisted) {
          const li = document.createElement('li')
          li.setAttribute('data-mol-id', `row-${item.id}`)
          const span = document.createElement('span')
          span.textContent = item.name
          li.appendChild(span)
          localMounted.push(
            mount(ConfirmButton, {
              target: li,
              props: {
                label: `Delete ${item.name}`,
                confirmLabel: `Confirm ${item.name}?`,
                onConfirm: async () => {
                  await deleteOnServer(item.id)
                  renderView()
                },
              },
            }),
          )
          ul.appendChild(li)
        }
        target.appendChild(ul)
        flushSync()
      }
      renderView()
      return () => {
        for (const inst of localMounted.splice(0)) unmount(inst)
      }
    }

    const host = document.createElement('div')
    document.body.appendChild(host)
    hosts.push(host)
    const cleanupFirst = mountScreen(host)

    const deleteAlpha = getByRole(host, 'button', { name: 'Delete Alpha' })
    flushSync(() => deleteAlpha.click())
    flushSync(() => deleteAlpha.click())
    await new Promise((resolve) => setTimeout(resolve, 0))

    const listAfterFirst = host.querySelector('[data-mol-id="collection-list"]')
    expect(listAfterFirst).not.toBeNull()
    expect(listAfterFirst?.querySelectorAll('li')).toHaveLength(1)
    expect(listAfterFirst?.textContent).toContain('Beta')
    expect(host.querySelector('[data-mol-id="collection-empty"]')).toBeNull()

    const deleteBeta = getByRole(host, 'button', { name: 'Delete Beta' })
    flushSync(() => deleteBeta.click())
    flushSync(() => deleteBeta.click())
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(host.querySelector('[data-mol-id="collection-list"]')).toBeNull()
    expect(host.querySelector('[data-mol-id="collection-empty"]')).not.toBeNull()
    expect(getByRole(host, 'heading', { level: 2 }).textContent).toBe('No items remaining')
    cleanupFirst()

    const reloadHost = document.createElement('div')
    document.body.appendChild(reloadHost)
    hosts.push(reloadHost)
    const cleanupReload = mountScreen(reloadHost)
    expect(reloadHost.querySelector('[data-mol-id="collection-list"]')).toBeNull()
    expect(reloadHost.querySelector('[data-mol-id="collection-empty"]')).not.toBeNull()
    expect(getByRole(reloadHost, 'heading', { level: 2 }).textContent).toBe('No items remaining')
    cleanupReload()
  })
})
