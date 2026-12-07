// @vitest-environment jsdom
import { getByRole } from '@testing-library/dom'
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

import { flushSync, mount, unmount } from 'svelte'

const { default: EmptyState } = await import('../components/EmptyState.svelte')

const mounted: Array<ReturnType<typeof mount>> = []
const hosts: HTMLElement[] = []

afterEach(() => {
  for (const instance of mounted.splice(0)) unmount(instance)
  for (const host of hosts.splice(0)) host.remove()
  document.body.innerHTML = ''
})

describe('EmptyState heading level', () => {
  it('renders its title as an h2 so empty pages do not skip from h1 to h3', () => {
    const host = document.createElement('div')
    document.body.appendChild(host)
    hosts.push(host)
    mounted.push(
      mount(EmptyState, {
        target: host,
        props: { title: 'No items yet', description: 'Add one.' },
      }),
    )
    flushSync()
    const heading = getByRole(host, 'heading', { level: 2 })
    expect(heading.textContent).toBe('No items yet')
  })
})
