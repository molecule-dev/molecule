// @vitest-environment jsdom
/**
 * Unit tests for the Svelte `EditorToolbar` — a port of
 * `@molecule/app-editor-toolbar-react/src/__tests__/editor-toolbar.test.tsx`:
 * the same behavioral assertions, rendered with a real mount (jsdom).
 *
 * React's suite stubs the wired ClassMap and the UI `Button`; this port stubs
 * the ClassMap the same way and renders the real Svelte `Button` over it. The
 * sticky assertion reads the serialized style attribute (`position: sticky`),
 * the form the DOM keeps for every framework.
 *
 * @module
 */

import { createRawSnippet, flushSync, mount, type Snippet, unmount } from 'svelte'
import { afterEach, describe, expect, it, vi } from 'vitest'

// A ClassMap proxy echoing each accessed member back as its token (e.g.
// `flex`), so tests can assert which cm.* class was applied without a real
// bond — the same mock the React tests use.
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

import {
  EditorToolbar,
  EditorToolbarActions,
  EditorToolbarGroup,
  EditorToolbarTitle,
} from '../components.js'
import type { EditorToolbarProps } from '../types.js'

/** A snippet rendering the given markup, the way a caller fills a slot. */
const raw = (html: string): Snippet => createRawSnippet(() => ({ render: () => html }))

/** Components mounted by the running test, torn down after each. */
const instances: Array<ReturnType<typeof mount>> = []

afterEach(async () => {
  for (const inst of instances.splice(0)) await unmount(inst)
  document.body.innerHTML = ''
})

/**
 * Renders an {@link EditorToolbar} and returns the markup it produced.
 *
 * @param props - The toolbar props (its snippets built with {@link raw}).
 * @returns The rendered markup.
 */
const render = (props: EditorToolbarProps): string => {
  const container = document.createElement('div')
  document.body.appendChild(container)
  instances.push(mount(EditorToolbar, { target: container, props }))
  flushSync()
  return container.innerHTML
}

describe('EditorToolbar', () => {
  it('renders the title inside an <h1>', () => {
    const markup = render({ title: raw('My Post') })
    expect(markup).toContain('<h1')
    expect(markup).toContain('My Post')
  })

  it('renders the badge and leading slots', () => {
    const markup = render({
      title: raw('T'),
      badge: raw('<span data-badge></span>'),
      leading: raw('<span data-leading></span>'),
    })
    expect(markup).toContain('data-badge=""')
    expect(markup).toContain('data-leading=""')
  })

  it('renders primary and secondary action buttons', () => {
    const markup = render({
      title: raw('T'),
      primaryActions: [{ id: 'save', label: 'Save', onClick: () => {} }],
      secondaryActions: [{ id: 'help', label: 'Help', onClick: () => {} }],
    })
    expect(markup).toContain('Save')
    expect(markup).toContain('Help')
  })

  it('renders an action as an anchor when it has an href', () => {
    const markup = render({
      title: raw('T'),
      primaryActions: [{ id: 'view', label: 'View', href: '/preview' }],
    })
    expect(markup).toContain('href="/preview"')
  })

  it('disables an action flagged disabled', () => {
    const markup = render({
      title: raw('T'),
      primaryActions: [{ id: 'save', label: 'Save', onClick: () => {}, disabled: true }],
    })
    expect(markup).toMatch(/<button[^>]*disabled/)
  })

  it('applies the sticky inline style by default and drops it when sticky is false', () => {
    expect(render({ title: raw('T') })).toContain('position: sticky')
    expect(render({ title: raw('T'), sticky: false })).not.toContain('position: sticky')
  })

  it('sets data-mol-id and forwards className', () => {
    const markup = render({ title: raw('T'), dataMolId: 'et-x', className: 'et-cls' })
    expect(markup).toContain('data-mol-id="et-x"')
    expect(markup).toContain('et-cls')
  })

  it('renders composable children directly inside the toolbar', () => {
    const markup = render({
      className: 'custom-toolbar',
      children: raw('<span data-custom>Custom toolbar content</span>'),
    })
    expect(markup).toContain('custom-toolbar')
    expect(markup).toContain('data-custom=""')
    expect(markup).toContain('Custom toolbar content')
    expect(markup).not.toContain('<h1')
  })

  it('renders compound sub-components with merged className and data-mol-id', () => {
    const grpHost = document.createElement('div')
    const titleHost = document.createElement('div')
    const actHost = document.createElement('div')
    document.body.append(grpHost, titleHost, actHost)

    instances.push(
      mount(EditorToolbarGroup, {
        target: grpHost,
        props: { className: 'grp-cls', dataMolId: 'grp', children: raw('<span>Group</span>') },
      }),
    )
    instances.push(
      mount(EditorToolbarTitle, {
        target: titleHost,
        props: { className: 'title-cls', dataMolId: 'ttl', children: 'Draft' },
      }),
    )
    instances.push(
      mount(EditorToolbarActions, {
        target: actHost,
        props: {
          className: 'act-cls',
          dataMolId: 'act',
          children: raw('<button type="button">Save</button>'),
        },
      }),
    )
    flushSync()

    expect(grpHost.innerHTML).toContain('grp-cls')
    expect(grpHost.innerHTML).toContain('data-mol-id="grp"')
    expect(titleHost.innerHTML).toContain('title-cls')
    expect(titleHost.innerHTML).toContain('data-mol-id="ttl"')
    expect(titleHost.innerHTML).toContain('<h1')
    expect(titleHost.innerHTML).toContain('Draft')
    expect(actHost.innerHTML).toContain('act-cls')
    expect(actHost.innerHTML).toContain('data-mol-id="act"')
    expect(actHost.innerHTML).toContain('Save')
  })
})
