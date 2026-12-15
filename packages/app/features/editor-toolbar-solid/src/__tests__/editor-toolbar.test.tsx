// @vitest-environment jsdom
/**
 * Unit tests for the Solid `EditorToolbar` — a port of
 * `@molecule/app-editor-toolbar-react/src/__tests__/editor-toolbar.test.tsx`:
 * the same behavioral assertions, rendered with Solid in jsdom and asserted on
 * the markup the component produces.
 *
 * React's suite stubs the wired ClassMap and the UI `Button`; this port stubs
 * the ClassMap the same way and renders the real Solid `Button` over it. The
 * sticky assertion reads the serialized style attribute (`position: sticky`),
 * the form the DOM keeps for every framework.
 *
 * @module
 */

import { render } from 'solid-js/web'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { EditorToolbarProps } from '../types.js'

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

const { EditorToolbar, EditorToolbarActions, EditorToolbarGroup, EditorToolbarTitle } =
  await import('../EditorToolbar.jsx')

const disposers: Array<() => void> = []

afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose()
  document.body.innerHTML = ''
})

/**
 * Renders an {@link EditorToolbar} and returns the markup it produced.
 *
 * @param props - The toolbar props.
 * @returns The rendered markup.
 */
const renderToolbar = (props: EditorToolbarProps): string => {
  const container = document.createElement('div')
  document.body.appendChild(container)
  disposers.push(render(() => <EditorToolbar {...props} />, container))
  return container.innerHTML
}

describe('EditorToolbar', () => {
  it('renders the title inside an <h1>', () => {
    const markup = renderToolbar({ title: 'My Post' })
    expect(markup).toContain('<h1')
    expect(markup).toContain('My Post')
  })

  it('renders the badge and leading slots', () => {
    const markup = renderToolbar({
      title: 'T',
      badge: <span data-badge="" />,
      leading: <span data-leading="" />,
    })
    expect(markup).toContain('data-badge=""')
    expect(markup).toContain('data-leading=""')
  })

  it('renders primary and secondary action buttons', () => {
    const markup = renderToolbar({
      title: 'T',
      primaryActions: [{ id: 'save', label: 'Save', onClick: () => {} }],
      secondaryActions: [{ id: 'help', label: 'Help', onClick: () => {} }],
    })
    expect(markup).toContain('Save')
    expect(markup).toContain('Help')
  })

  it('renders an action as an anchor when it has an href', () => {
    const markup = renderToolbar({
      title: 'T',
      primaryActions: [{ id: 'view', label: 'View', href: '/preview' }],
    })
    expect(markup).toContain('href="/preview"')
  })

  it('disables an action flagged disabled', () => {
    const markup = renderToolbar({
      title: 'T',
      primaryActions: [{ id: 'save', label: 'Save', onClick: () => {}, disabled: true }],
    })
    expect(markup).toMatch(/<button[^>]*disabled/)
  })

  it('applies the sticky inline style by default and drops it when sticky is false', () => {
    expect(renderToolbar({ title: 'T' })).toContain('position: sticky')
    expect(renderToolbar({ title: 'T', sticky: false })).not.toContain('position: sticky')
  })

  it('sets data-mol-id and forwards className', () => {
    const markup = renderToolbar({ title: 'T', dataMolId: 'et-x', className: 'et-cls' })
    expect(markup).toContain('data-mol-id="et-x"')
    expect(markup).toContain('et-cls')
  })

  it('renders composable children directly inside the toolbar', () => {
    const container = document.createElement('div')
    document.body.appendChild(container)
    disposers.push(
      render(
        () => (
          <EditorToolbar className="custom-toolbar">
            <span data-custom="">Custom toolbar content</span>
          </EditorToolbar>
        ),
        container,
      ),
    )
    expect(container.innerHTML).toContain('custom-toolbar')
    expect(container.innerHTML).toContain('data-custom=""')
    expect(container.innerHTML).toContain('Custom toolbar content')
    expect(container.innerHTML).not.toContain('<h1')
  })

  it('renders compound sub-components with merged className and data-mol-id', () => {
    const container = document.createElement('div')
    document.body.appendChild(container)
    disposers.push(
      render(
        () => (
          <EditorToolbar dataMolId="tb">
            <EditorToolbarGroup className="grp-cls" dataMolId="grp">
              <EditorToolbarTitle className="title-cls" dataMolId="ttl">
                Draft
              </EditorToolbarTitle>
            </EditorToolbarGroup>
            <EditorToolbarActions className="act-cls" dataMolId="act">
              <button type="button">Save</button>
            </EditorToolbarActions>
          </EditorToolbar>
        ),
        container,
      ),
    )
    expect(container.innerHTML).toContain('grp-cls')
    expect(container.innerHTML).toContain('data-mol-id="grp"')
    expect(container.innerHTML).toContain('title-cls')
    expect(container.innerHTML).toContain('data-mol-id="ttl"')
    expect(container.innerHTML).toContain('<h1')
    expect(container.innerHTML).toContain('Draft')
    expect(container.innerHTML).toContain('act-cls')
    expect(container.innerHTML).toContain('data-mol-id="act"')
    expect(container.innerHTML).toContain('Save')
  })
})
