// @vitest-environment jsdom
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { act, cleanup, fireEvent, render } from '@testing-library/react'
import { createRef, useState } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { ConfirmButton } from '../components/ConfirmButton.js'
import { EmptyState } from '../components/EmptyState.js'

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

vi.mock('@molecule/app-react', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useTranslation: () => ({
    t: (_key: string, _values: unknown, opts?: { defaultValue?: string }) =>
      opts?.defaultValue ?? _key,
  }),
}))

interface PersistedItem {
  id: string
  name: string
}

const tempDirs: string[] = []

function readPersistedItems(storagePath: string): PersistedItem[] {
  return JSON.parse(readFileSync(storagePath, 'utf8')) as PersistedItem[]
}

async function deletePersistedItem(storagePath: string, id: string): Promise<void> {
  // Models a 204 No Content response updating serialized persistent storage on disk.
  await Promise.resolve()
  const remaining = readPersistedItems(storagePath).filter((entry) => entry.id !== id)
  writeFileSync(storagePath, JSON.stringify(remaining), 'utf8')
}

function PersistedCollectionScreen({ storagePath }: { storagePath: string }) {
  const [items, setItems] = useState<PersistedItem[]>(() => readPersistedItems(storagePath))
  const removeItem = async (id: string) => {
    await deletePersistedItem(storagePath, id)
    setItems(readPersistedItems(storagePath))
  }
  if (items.length === 0) {
    return (
      <EmptyState
        data-mol-id="collection-empty"
        title="No items remaining"
        description="Add a new record."
      />
    )
  }
  return (
    <ul data-mol-id="collection-list">
      {items.map((item) => (
        <li key={item.id} data-mol-id={`row-${item.id}`}>
          <span>{item.name}</span>
          <ConfirmButton
            label={`Delete ${item.name}`}
            confirmLabel={`Confirm ${item.name}?`}
            onConfirm={() => removeItem(item.id)}
          />
        </li>
      ))}
    </ul>
  )
}

afterEach(() => {
  cleanup()
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('EmptyState root attributes and destructive delete lifecycle', () => {
  it('forwards root data-*, aria-*, id, role, and ref while keeping h2 heading semantics', () => {
    const ref = createRef<HTMLDivElement>()
    const { container, getByRole } = render(
      <EmptyState
        ref={ref}
        title="No projects yet"
        description="Create one to begin."
        id="projects-empty-state"
        role="status"
        aria-label="Empty projects list"
        data-mol-id="projects-empty"
        data-testid="empty-root"
        data-section="catalog"
        disabled
      />,
    )

    const root = container.firstElementChild as HTMLDivElement
    expect(ref.current).toBe(root)
    expect(root.id).toBe('projects-empty-state')
    expect(root.getAttribute('role')).toBe('status')
    expect(root.getAttribute('aria-label')).toBe('Empty projects list')
    expect(root.getAttribute('data-mol-id')).toBe('projects-empty')
    expect(root.getAttribute('data-testid')).toBe('empty-root')
    expect(root.getAttribute('data-section')).toBe('catalog')
    expect(root.hasAttribute('disabled')).toBe(false)

    const heading = getByRole('heading', { level: 2 })
    expect(heading.textContent).toBe('No projects yet')
  })

  it('preserves explicit automationId and testId precedence over raw data-mol-id and data-testid', () => {
    const { container } = render(
      <EmptyState
        title="No invoices"
        automationId="explicit-mol-id"
        data-mol-id="raw-mol-id"
        testId="explicit-test-id"
        data-testid="raw-test-id"
      />,
    )

    const root = container.firstElementChild as HTMLDivElement
    expect(root.getAttribute('data-mol-id')).toBe('explicit-mol-id')
    expect(root.getAttribute('data-testid')).toBe('explicit-test-id')
  })

  it('transitions from a multi-item list to settled remaining items and then EmptyState across destructive deletes and reload', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mol-react-empty-state-'))
    tempDirs.push(dir)
    const storagePath = join(dir, 'items.json')
    writeFileSync(
      storagePath,
      JSON.stringify([
        { id: 'item-1', name: 'Alpha' },
        { id: 'item-2', name: 'Beta' },
      ]),
      'utf8',
    )

    const firstMount = render(<PersistedCollectionScreen storagePath={storagePath} />)

    // Delete first item (two-step ConfirmButton: arm, then confirm).
    const deleteAlpha = firstMount.getByRole('button', { name: 'Delete Alpha' })
    fireEvent.click(deleteAlpha)
    await act(async () => {
      fireEvent.click(deleteAlpha)
      await Promise.resolve()
    })

    // Settled list stays mounted with the remaining item and persisted disk storage reflects deletion.
    const listAfterFirst = firstMount.container.querySelector('[data-mol-id="collection-list"]')
    expect(listAfterFirst).not.toBeNull()
    expect(listAfterFirst?.querySelectorAll('li')).toHaveLength(1)
    expect(listAfterFirst?.textContent).toContain('Beta')
    expect(firstMount.container.querySelector('[data-mol-id="collection-empty"]')).toBeNull()
    expect(readPersistedItems(storagePath)).toEqual([{ id: 'item-2', name: 'Beta' }])

    // Delete last item: list unmounts cleanly and EmptyState mounts with data-mol-id.
    const deleteBeta = firstMount.getByRole('button', { name: 'Delete Beta' })
    fireEvent.click(deleteBeta)
    await act(async () => {
      fireEvent.click(deleteBeta)
      await Promise.resolve()
    })

    expect(firstMount.container.querySelector('[data-mol-id="collection-list"]')).toBeNull()
    const emptyEl = firstMount.container.querySelector('[data-mol-id="collection-empty"]')
    expect(emptyEl).not.toBeNull()
    expect(firstMount.getByRole('heading', { level: 2 }).textContent).toBe('No items remaining')
    expect(readPersistedItems(storagePath)).toEqual([])

    // Full unmount + cleanup, then fresh mount hydrates exclusively from serialized storage on disk.
    firstMount.unmount()
    cleanup()
    const reloaded = render(<PersistedCollectionScreen storagePath={storagePath} />)
    expect(reloaded.container.querySelector('[data-mol-id="collection-list"]')).toBeNull()
    expect(reloaded.container.querySelector('[data-mol-id="collection-empty"]')).not.toBeNull()
    expect(reloaded.getByRole('heading', { level: 2 }).textContent).toBe('No items remaining')
  })
})
