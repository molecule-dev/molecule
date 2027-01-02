// @vitest-environment jsdom
/**
 * Vue port of `@molecule/app-ui-react`'s `empty-state-attributes` test.
 *
 * @module
 */
import { within } from '@testing-library/dom'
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

vi.mock('@molecule/app-vue', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useTranslation: () => ({
    t: (_key: string, _values: unknown, opts?: { defaultValue?: string }) =>
      opts?.defaultValue ?? _key,
  }),
}))

import { createApp, defineComponent, h, nextTick, ref } from 'vue'

const { ConfirmButton } = await import('../components/ConfirmButton.js')
const { EmptyState } = await import('../components/EmptyState.js')

afterEach(() => {
  document.body.innerHTML = ''
})

describe('EmptyState root attributes and destructive delete lifecycle', () => {
  it('forwards root data-*, aria-*, id, role, and ref while keeping h2 heading semantics', () => {
    const host = document.createElement('div')
    document.body.appendChild(host)
    const emptyRef = ref<{ $el?: HTMLDivElement } | null>(null)
    const app = createApp({
      render: () =>
        h(EmptyState, {
          ref: emptyRef,
          title: 'No projects yet',
          description: 'Create one to begin.',
          id: 'projects-empty-state',
          role: 'status',
          'aria-label': 'Empty projects list',
          'data-mol-id': 'projects-empty',
          'data-testid': 'empty-root',
          'data-section': 'catalog',
          disabled: true,
        }),
    })
    app.mount(host)

    const root = host.firstElementChild as HTMLDivElement
    expect(emptyRef.value?.$el).toBe(root)
    expect(root.id).toBe('projects-empty-state')
    expect(root.getAttribute('role')).toBe('status')
    expect(root.getAttribute('aria-label')).toBe('Empty projects list')
    expect(root.getAttribute('data-mol-id')).toBe('projects-empty')
    expect(root.getAttribute('data-testid')).toBe('empty-root')
    expect(root.getAttribute('data-section')).toBe('catalog')
    expect(root.hasAttribute('disabled')).toBe(false)
    expect(within(host).getByRole('heading', { level: 2 }).textContent).toBe('No projects yet')
    app.unmount()
  })

  it('preserves explicit automationId and testId precedence over raw data-mol-id and data-testid', () => {
    const host = document.createElement('div')
    document.body.appendChild(host)
    const app = createApp({
      render: () =>
        h(EmptyState, {
          title: 'No invoices',
          automationId: 'explicit-mol-id',
          'data-mol-id': 'raw-mol-id',
          testId: 'explicit-test-id',
          'data-testid': 'raw-test-id',
        }),
    })
    app.mount(host)

    const root = host.firstElementChild as HTMLDivElement
    expect(root.getAttribute('data-mol-id')).toBe('explicit-mol-id')
    expect(root.getAttribute('data-testid')).toBe('explicit-test-id')
    app.unmount()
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

    const CollectionScreen = defineComponent({
      setup() {
        const items = ref([...persisted])
        const removeItem = async (id: string) => {
          await deleteOnServer(id)
          items.value = [...persisted]
        }
        return () => {
          if (items.value.length === 0) {
            return h(EmptyState, {
              'data-mol-id': 'collection-empty',
              title: 'No items remaining',
              description: 'Add a new record.',
            })
          }
          return h(
            'ul',
            { 'data-mol-id': 'collection-list' },
            items.value.map((item) =>
              h('li', { key: item.id, 'data-mol-id': `row-${item.id}` }, [
                h('span', item.name),
                h(ConfirmButton, {
                  label: `Delete ${item.name}`,
                  confirmLabel: `Confirm ${item.name}?`,
                  onConfirm: () => removeItem(item.id),
                }),
              ]),
            ),
          )
        }
      },
    })

    const host = document.createElement('div')
    document.body.appendChild(host)
    const app = createApp(CollectionScreen)
    app.mount(host)

    const deleteAlpha = within(host).getByRole('button', { name: 'Delete Alpha' })
    deleteAlpha.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await nextTick()
    deleteAlpha.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await new Promise((resolve) => setTimeout(resolve, 0))
    await nextTick()

    const listAfterFirst = host.querySelector('[data-mol-id="collection-list"]')
    expect(listAfterFirst).not.toBeNull()
    expect(listAfterFirst?.querySelectorAll('li')).toHaveLength(1)
    expect(listAfterFirst?.textContent).toContain('Beta')
    expect(host.querySelector('[data-mol-id="collection-empty"]')).toBeNull()

    const deleteBeta = within(host).getByRole('button', { name: 'Delete Beta' })
    deleteBeta.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await nextTick()
    deleteBeta.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await new Promise((resolve) => setTimeout(resolve, 0))
    await nextTick()

    expect(host.querySelector('[data-mol-id="collection-list"]')).toBeNull()
    expect(host.querySelector('[data-mol-id="collection-empty"]')).not.toBeNull()
    expect(within(host).getByRole('heading', { level: 2 }).textContent).toBe('No items remaining')
    app.unmount()

    const reloadHost = document.createElement('div')
    document.body.appendChild(reloadHost)
    const reloadedApp = createApp(CollectionScreen)
    reloadedApp.mount(reloadHost)
    expect(reloadHost.querySelector('[data-mol-id="collection-list"]')).toBeNull()
    expect(reloadHost.querySelector('[data-mol-id="collection-empty"]')).not.toBeNull()
    expect(within(reloadHost).getByRole('heading', { level: 2 }).textContent).toBe(
      'No items remaining',
    )
    reloadedApp.unmount()
  })
})
