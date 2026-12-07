// @vitest-environment jsdom
import { cleanup, render } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { EmptyState } from '../components/EmptyState.js'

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

afterEach(cleanup)

describe('EmptyState heading level', () => {
  it('renders its title as an h2 so empty pages do not skip from h1 to h3', () => {
    const { getByRole } = render(<EmptyState title="No items yet" description="Add one." />)
    const heading = getByRole('heading', { level: 2 })
    expect(heading.textContent).toBe('No items yet')
  })
})
