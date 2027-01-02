// @vitest-environment jsdom
import { waitFor, within } from '@testing-library/dom'
import { createSignal, For, Show } from 'solid-js'
import { render } from 'solid-js/web'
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

vi.mock('@molecule/app-solid', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useTranslation: () => ({
    t: (_key: string, _values: unknown, opts?: { defaultValue?: string }) =>
      opts?.defaultValue ?? _key,
  }),
}))

const { ConfirmButton } = await import('../components/ConfirmButton.jsx')
const { EmptyState } = await import('../components/EmptyState.jsx')

const disposers: Array<() => void> = []

afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose()
  document.body.innerHTML = ''
})

describe('EmptyState root attributes and destructive delete lifecycle', () => {
  it('forwards root data-*, aria-*, id, role, and ref while keeping h2 heading semantics', () => {
    let refEl: HTMLDivElement | undefined
    const container = document.createElement('div')
    document.body.appendChild(container)
    disposers.push(
      render(
        () => (
          <EmptyState
            ref={(el) => {
              refEl = el
            }}
            title="No projects yet"
            description="Create one to begin."
            id="projects-empty-state"
            role="status"
            aria-label="Empty projects list"
            data-mol-id="projects-empty"
            data-testid="empty-root"
            data-section="catalog"
            disabled
          />
        ),
        container,
      ),
    )

    const root = container.firstElementChild as HTMLDivElement
    expect(refEl).toBe(root)
    expect(root.id).toBe('projects-empty-state')
    expect(root.getAttribute('role')).toBe('status')
    expect(root.getAttribute('aria-label')).toBe('Empty projects list')
    expect(root.getAttribute('data-mol-id')).toBe('projects-empty')
    expect(root.getAttribute('data-testid')).toBe('empty-root')
    expect(root.getAttribute('data-section')).toBe('catalog')
    expect(root.hasAttribute('disabled')).toBe(false)
    expect(within(container).getByRole('heading', { level: 2 }).textContent).toBe('No projects yet')
  })

  it('preserves explicit automationId and testId precedence over raw data-mol-id and data-testid', () => {
    const container = document.createElement('div')
    document.body.appendChild(container)
    disposers.push(
      render(
        () => (
          <EmptyState
            title="No invoices"
            automationId="explicit-mol-id"
            data-mol-id="raw-mol-id"
            testId="explicit-test-id"
            data-testid="raw-test-id"
          />
        ),
        container,
      ),
    )

    const root = container.firstElementChild as HTMLDivElement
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

    function CollectionScreen() {
      const [items, setItems] = createSignal([...persisted])
      const removeItem = async (id: string) => {
        await deleteOnServer(id)
        setItems([...persisted])
      }
      return (
        <Show
          when={items().length > 0}
          fallback={
            <EmptyState
              data-mol-id="collection-empty"
              title="No items remaining"
              description="Add a new record."
            />
          }
        >
          <ul data-mol-id="collection-list">
            <For each={items()}>
              {(item) => (
                <li data-mol-id={`row-${item.id}`}>
                  <span>{item.name}</span>
                  <ConfirmButton
                    label={`Delete ${item.name}`}
                    confirmLabel={`Confirm ${item.name}?`}
                    onConfirm={() => removeItem(item.id)}
                  />
                </li>
              )}
            </For>
          </ul>
        </Show>
      )
    }

    const container = document.createElement('div')
    document.body.appendChild(container)
    const disposeFirst = render(() => <CollectionScreen />, container)

    const deleteAlpha = within(container).getByRole('button', { name: 'Delete Alpha' })
    deleteAlpha.click()
    deleteAlpha.click()
    await waitFor(() =>
      expect(container.querySelectorAll('[data-mol-id="collection-list"] li')).toHaveLength(1),
    )
    expect(container.querySelector('[data-mol-id="collection-list"]')?.textContent).toContain(
      'Beta',
    )
    expect(container.querySelector('[data-mol-id="collection-empty"]')).toBeNull()

    const deleteBeta = within(container).getByRole('button', { name: 'Delete Beta' })
    deleteBeta.click()
    deleteBeta.click()
    await waitFor(() =>
      expect(container.querySelector('[data-mol-id="collection-empty"]')).not.toBeNull(),
    )
    expect(container.querySelector('[data-mol-id="collection-list"]')).toBeNull()
    expect(within(container).getByRole('heading', { level: 2 }).textContent).toBe(
      'No items remaining',
    )
    disposeFirst()

    const reloadContainer = document.createElement('div')
    document.body.appendChild(reloadContainer)
    disposers.push(render(() => <CollectionScreen />, reloadContainer))
    expect(reloadContainer.querySelector('[data-mol-id="collection-list"]')).toBeNull()
    expect(reloadContainer.querySelector('[data-mol-id="collection-empty"]')).not.toBeNull()
    expect(within(reloadContainer).getByRole('heading', { level: 2 }).textContent).toBe(
      'No items remaining',
    )
  })
})
