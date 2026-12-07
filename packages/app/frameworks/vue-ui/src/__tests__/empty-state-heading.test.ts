// @vitest-environment jsdom
/**
 * EmptyState renders its title as an `h2` so empty pages do not skip from `h1`
 * to `h3`.
 *
 * Vue port of `@molecule/app-ui-react`'s `empty-state-heading` test.
 *
 * @module
 */
import { within } from '@testing-library/dom'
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

import { createApp, h } from 'vue'

const { EmptyState } = await import('../components/EmptyState.js')

afterEach(() => {
  document.body.innerHTML = ''
})

describe('EmptyState heading level', () => {
  it('renders its title as an h2 so empty pages do not skip from h1 to h3', () => {
    const host = document.createElement('div')
    document.body.appendChild(host)
    const app = createApp({
      render: () => h(EmptyState, { title: 'No items yet', description: 'Add one.' }),
    })
    app.mount(host)
    const heading = within(host).getByRole('heading', { level: 2 })
    expect(heading.textContent).toBe('No items yet')
    expect(host.querySelector('h3')).toBeNull()
    app.unmount()
  })
})
