// @vitest-environment jsdom
import { within } from '@testing-library/dom'
import { render } from 'solid-js/web'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('@molecule/app-ui', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getClassMap: () => ({
    cn: (...cls: unknown[]) => cls.filter((c) => typeof c === 'string' && c.length > 0).join(' '),
    emptyState: 'empty-state',
    emptyStateIcon: 'empty-state-icon',
    emptyStateTitle: 'empty-state-title',
    emptyStateDescription: 'empty-state-description',
    emptyStateAction: 'empty-state-action',
  }),
}))

const { EmptyState } = await import('../components/EmptyState.jsx')

const disposers: Array<() => void> = []

afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose()
  document.body.innerHTML = ''
})

describe('EmptyState heading level', () => {
  it('renders its title as an h2 so empty pages do not skip from h1 to h3', () => {
    const container = document.createElement('div')
    document.body.appendChild(container)
    disposers.push(
      render(() => <EmptyState title="No items yet" description="Add one." />, container),
    )
    const heading = within(container).getByRole('heading', { level: 2 })
    expect(heading.textContent).toBe('No items yet')
  })
})
