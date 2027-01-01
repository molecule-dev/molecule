// @vitest-environment jsdom

import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { act, fireEvent, render, screen, within } from '@testing-library/react'
import type { ReactNode } from 'react'
import React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { createSimpleI18nProvider } from '@molecule/app-i18n'
import { I18nProvider } from '@molecule/app-react'
import { setClassMap, type UIClassMap } from '@molecule/app-ui'

import { ThreadTree } from '../ThreadTree.js'
import type { Comment } from '../types.js'
import { CommentsSection } from './readme-example.js'

/**
 * Build a UIClassMap stub via Proxy: `cn(...)` joins truthy strings,
 * `sp(...)` returns either a token string or a `{}` style object based on
 * arity, and every other property/method access returns its key as a string.
 *
 * @returns A stub UIClassMap suitable for tests.
 */
function buildStubClassMap(): UIClassMap {
  const handler: ProxyHandler<Record<string, unknown>> = {
    get(_target, prop): unknown {
      if (prop === 'cn') {
        return (...classes: unknown[]) =>
          classes.filter((c) => typeof c === 'string' && c.length > 0).join(' ')
      }
      if (prop === 'sp') {
        return (...args: unknown[]) => {
          if (args.length === 1 && typeof args[0] === 'object') return {}
          return `sp-${args.join('-')}`
        }
      }
      const token = String(prop)
      const fn = (..._args: unknown[]): string => token
      return new Proxy(fn, {
        get(_t, key) {
          if (key === Symbol.toPrimitive || key === 'toString') return () => token
          return undefined
        },
      })
    },
  }
  return new Proxy({}, handler) as unknown as UIClassMap
}

/**
 * Wrap children in I18nProvider so `t()` resolves with English fallbacks.
 *
 * @param props - Props.
 * @param props.children - Children.
 * @returns The wrapped element tree.
 */
function Wrap({ children }: { children: ReactNode }): React.ReactElement {
  return <I18nProvider provider={createSimpleI18nProvider('en')}>{children}</I18nProvider>
}

const SAMPLE: Comment[] = [
  {
    id: 'c1',
    author: 'alice',
    body: 'top-level',
    score: 12,
    children: [
      {
        id: 'c1-1',
        author: 'bob',
        body: 'first reply',
        score: 4,
        children: [{ id: 'c1-1-1', author: 'carol', body: 'deep reply', score: 1 }],
      },
      {
        id: 'c1-2',
        author: 'dave',
        body: 'sibling',
      },
    ],
  },
  {
    id: 'c2',
    author: 'eve',
    body: 'another top-level',
  },
]

beforeEach(() => {
  setClassMap(buildStubClassMap())
})

afterEach(() => {
  vi.clearAllMocks()
})

describe('<ThreadTree>', () => {
  it('renders all top-level comments and their nested replies by default', () => {
    render(
      <Wrap>
        <ThreadTree comments={SAMPLE} />
      </Wrap>,
    )
    expect(screen.getByText('top-level')).toBeTruthy()
    expect(screen.getByText('first reply')).toBeTruthy()
    expect(screen.getByText('deep reply')).toBeTruthy()
    expect(screen.getByText('sibling')).toBeTruthy()
    expect(screen.getByText('another top-level')).toBeTruthy()
  })

  it('respects defaultCollapsedDepth — collapses children at the threshold', () => {
    render(
      <Wrap>
        <ThreadTree comments={SAMPLE} defaultCollapsedDepth={1} />
      </Wrap>,
    )
    // Depth 0 always rendered: body visible + header visible.
    expect(screen.getByText('top-level')).toBeTruthy()
    expect(screen.getByText('alice')).toBeTruthy()
    // Depth-1 node `c1-1` has children, so it auto-collapses. Its header
    // (author "bob") still renders so the viewer can re-expand it; its
    // body and descendants are hidden.
    expect(screen.getByText('bob')).toBeTruthy()
    expect(screen.queryByText('first reply')).toBeNull()
    // Depth 2 ("deep reply") is hidden under the collapsed depth-1 parent.
    expect(screen.queryByText('deep reply')).toBeNull()
    // Depth-1 node `c1-2` has no children, so it renders fully.
    expect(screen.getByText('sibling')).toBeTruthy()
  })

  it('toggle button collapses and expands a sub-tree', () => {
    render(
      <Wrap>
        <ThreadTree comments={SAMPLE} />
      </Wrap>,
    )
    const toggleEl = document.querySelector(
      '[data-mol-id="thread-tree-toggle-c1"]',
    ) as HTMLButtonElement | null
    expect(toggleEl).toBeTruthy()
    expect(screen.getByText('first reply')).toBeTruthy()

    act(() => {
      toggleEl!.click()
    })

    // After collapsing c1: c1's body + all descendants are gone.
    // c1's header (with the author + score + toggle) stays so the user
    // can identify and re-expand the thread.
    expect(screen.queryByText('first reply')).toBeNull()
    expect(screen.queryByText('deep reply')).toBeNull()
    expect(screen.queryByText('sibling')).toBeNull()
    expect(screen.queryByText('top-level')).toBeNull()
    // Header still rendered — author is still in the DOM.
    expect(screen.getByText('alice')).toBeTruthy()

    act(() => {
      toggleEl!.click()
    })
    expect(screen.getByText('first reply')).toBeTruthy()
    expect(screen.getByText('top-level')).toBeTruthy()
  })

  it('fires onCollapse with the new collapsed state', () => {
    const onCollapse = vi.fn()
    render(
      <Wrap>
        <ThreadTree comments={SAMPLE} onCollapse={onCollapse} />
      </Wrap>,
    )
    const toggleEl = document.querySelector(
      '[data-mol-id="thread-tree-toggle-c1"]',
    ) as HTMLButtonElement
    act(() => {
      toggleEl.click()
    })
    expect(onCollapse).toHaveBeenCalledWith('c1', true)
    act(() => {
      toggleEl.click()
    })
    expect(onCollapse).toHaveBeenLastCalledWith('c1', false)
  })

  it('fires onReply with the comment id when the reply slot is wired', () => {
    const onReply = vi.fn()
    render(
      <Wrap>
        <CommentsSection initialComments={SAMPLE} onReply={onReply} />
      </Wrap>,
    )
    const replyEl = document.querySelector(
      '[data-mol-id="thread-tree-reply-c1-1"]',
    ) as HTMLButtonElement
    act(() => {
      replyEl.click()
    })
    expect(onReply).toHaveBeenCalledWith('c1-1')
  })

  it('fires onUpvote with the toggled state when the upvote slot is wired', () => {
    const onUpvote = vi.fn()
    render(
      <Wrap>
        <ThreadTree comments={SAMPLE} onUpvote={onUpvote} />
      </Wrap>,
    )
    const upvoteEl = document.querySelector(
      '[data-mol-id="thread-tree-upvote-c1"]',
    ) as HTMLButtonElement
    act(() => {
      upvoteEl.click()
    })
    expect(onUpvote).toHaveBeenCalledWith('c1', true)

    // The documented parent handles the same callback for nested comments.
    const example = readFileSync(join(__dirname, 'readme-example.tsx'), 'utf8').trimEnd()
    const source = readFileSync(join(__dirname, '../index.ts'), 'utf8').replace(/^ \* ?/gm, '')
    expect(source).toContain(['@example', '```tsx', example, '```'].join('\n'))
    const view = render(
      <Wrap>
        <CommentsSection initialComments={SAMPLE} onReply={vi.fn()} />
      </Wrap>,
    )
    const comment = within(view.container).getByText('first reply').closest('article')
    if (!comment) throw new Error('Expected the nested comment')
    const vote = within(comment).getByRole('button', { name: 'Upvote' })
    fireEvent.click(vote)
    expect(vote.getAttribute('aria-pressed')).toBe('true')
    expect(within(comment).getByText('5 points')).toBeTruthy()
    fireEvent.click(vote)
    expect(vote.getAttribute('aria-pressed')).toBe('false')
    expect(within(comment).getByText('4 points')).toBeTruthy()
  })

  it('renders a depth attribute that increments with nesting', () => {
    render(
      <Wrap>
        <ThreadTree comments={SAMPLE} />
      </Wrap>,
    )
    const c1 = document.querySelector('[data-mol-id="thread-tree-comment-c1"]')
    const c11 = document.querySelector('[data-mol-id="thread-tree-comment-c1-1"]')
    const c111 = document.querySelector('[data-mol-id="thread-tree-comment-c1-1-1"]')
    expect(c1?.getAttribute('data-thread-depth')).toBe('0')
    expect(c11?.getAttribute('data-thread-depth')).toBe('1')
    expect(c111?.getAttribute('data-thread-depth')).toBe('2')
  })

  it('renders plain nested lists without tree roles', () => {
    render(
      <Wrap>
        <ThreadTree comments={SAMPLE} />
      </Wrap>,
    )
    const root = document.querySelector('[data-mol-id="thread-tree"]')
    expect(root?.tagName).toBe('UL')
    expect(root?.getAttribute('role')).toBeNull()
    const nested = document.querySelector('[data-mol-id="thread-tree-comment-c1"] > ul')
    expect(nested?.getAttribute('role')).toBeNull()
    // A plain `li` inside a plain `ul` keeps its implicit `listitem` role.
    expect(
      document.querySelector('[data-mol-id="thread-tree-comment-c1"]')?.getAttribute('role'),
    ).toBeNull()
  })

  it('wires each collapse toggle to its replies list with aria-controls', () => {
    render(
      <Wrap>
        <ThreadTree comments={SAMPLE} />
      </Wrap>,
    )
    const toggleEl = document.querySelector(
      '[data-mol-id="thread-tree-toggle-c1"]',
    ) as HTMLButtonElement
    const replies = document.querySelector(
      '[data-mol-id="thread-tree-comment-c1"] > ul',
    ) as HTMLUListElement
    // The id is generated (`useId()`), never derived from the comment's data.
    expect(replies.id).not.toBe('c1')
    expect(toggleEl.getAttribute('aria-controls')).toBe(replies.id)
    // A comment without children has no replies list to point at.
    const leafToggle = document.querySelector(
      '[data-mol-id="thread-tree-toggle-c2"]',
    ) as HTMLButtonElement
    expect(leafToggle.getAttribute('aria-controls')).toBeNull()

    // While collapsed the list is not rendered, so `aria-controls` is dropped.
    act(() => {
      toggleEl.click()
    })
    expect(toggleEl.getAttribute('aria-controls')).toBeNull()
    expect(document.getElementById(replies.id)).toBeNull()

    act(() => {
      toggleEl.click()
    })
    const reopened = document.querySelector(
      '[data-mol-id="thread-tree-comment-c1"] > ul',
    ) as HTMLUListElement
    expect(toggleEl.getAttribute('aria-controls')).toBe(reopened.id)
  })

  it('merges className onto the root element', () => {
    render(
      <Wrap>
        <ThreadTree comments={SAMPLE} className="tt-custom" />
      </Wrap>,
    )
    const root = document.querySelector('[data-mol-id="thread-tree"]')
    expect(root?.className.split(' ')).toContain('tt-custom')
  })

  it('renders children when provided', () => {
    render(
      <Wrap>
        <ThreadTree comments={SAMPLE}>
          <li data-child="footer">Load more replies</li>
        </ThreadTree>
      </Wrap>,
    )
    expect(document.querySelector('[data-child="footer"]')?.textContent).toBe('Load more replies')
  })

  it('maps flat paginated roots and bounded direct replies into tree nodes with partial-tail recovery', () => {
    type FlatRow = { id: string; parentId: string | null; author: string; body: string }
    const paginatedRoots: FlatRow[] = [
      { id: 'r1', parentId: null, author: 'alice', body: 'Root one' },
      { id: 'r2', parentId: null, author: 'bob', body: 'Root two' },
    ]
    // Simulate bounded direct-reply fetch where r1 succeeds and r2's tail failed/hit budget.
    const boundedReplies: FlatRow[] = [
      { id: 'r1-a', parentId: 'r1', author: 'carol', body: 'Direct reply to root one' },
    ]
    const buildTree = (rows: FlatRow[]): Comment[] => {
      const byId = new Map<string, Comment>()
      for (const row of rows) {
        byId.set(row.id, { id: row.id, author: row.author, body: row.body, children: [] })
      }
      const roots: Comment[] = []
      for (const row of rows) {
        const node = byId.get(row.id)!
        const parent = row.parentId ? byId.get(row.parentId) : undefined
        if (parent) parent.children!.push(node)
        else roots.push(node)
      }
      return roots
    }

    const tree = buildTree([...paginatedRoots, ...boundedReplies])
    render(
      <Wrap>
        <ThreadTree comments={tree}>
          <li data-mol-id="partial-tail-notice">Load more replies</li>
        </ThreadTree>
      </Wrap>,
    )

    expect(screen.getByText('Root one')).toBeTruthy()
    expect(screen.getByText('Direct reply to root one')).toBeTruthy()
    expect(screen.getByText('Root two')).toBeTruthy()
    expect(document.querySelector('[data-mol-id="partial-tail-notice"]')).toBeTruthy()
  })
})
