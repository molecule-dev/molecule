// @vitest-environment jsdom
/**
 * Unit tests for the Vue `LeaderboardList` — a port of
 * `@molecule/app-leaderboard-list-react/src/__tests__/leaderboard-list.test.tsx`:
 * the same behavioral assertions, rendered with Vue in jsdom and asserted on
 * the markup the component produces.
 *
 * @module
 */

import { afterEach, describe, expect, it, vi } from 'vitest'

// A ClassMap proxy echoing each accessed member back as its token (e.g.
// `stack`), so tests can assert which cm.* class was applied without a real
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

import { createApp, defineComponent, h, type VNodeChild } from 'vue'

const {
  LeaderboardList,
  LeaderboardListActions,
  LeaderboardListBody,
  LeaderboardListEmptyState,
  LeaderboardListHeader,
  LeaderboardListTitle,
} = await import('../index.js')

afterEach(() => {
  document.body.innerHTML = ''
})

/** Renders a {@link LeaderboardList} and returns the markup it produced. */
const render = (
  props: Record<string, unknown>,
  slots?: Record<string, () => VNodeChild[]>,
): string => {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const app = createApp(defineComponent({ render: () => h(LeaderboardList, props, slots) }))
  app.mount(host)
  const markup = host.innerHTML
  app.unmount()
  host.remove()
  return markup
}

describe('LeaderboardList', () => {
  it('renders its children', () => {
    const markup = render(
      {},
      {
        default: () => [
          h('div', { key: 'a', 'data-row': 'a' }),
          h('div', { key: 'b', 'data-row': 'b' }),
        ],
      },
    )
    expect(markup).toContain('data-row="a"')
    expect(markup).toContain('data-row="b"')
  })

  it('renders the title and actions when present and omits the header otherwise', () => {
    const withHeader = render(
      {},
      {
        default: () => [h('div', { 'data-row': '' })],
        title: () => ['Top players'],
        actions: () => [h('button', { 'data-actions': '', type: 'button' })],
      },
    )
    expect(withHeader).toContain('Top players')
    expect(withHeader).toContain('data-actions')
    const without = render({}, { default: () => [h('div', { 'data-row': '' })] })
    expect(without).not.toContain('<header')
  })

  it('renders the emptyState when there are no children', () => {
    const markup = render({}, { emptyState: () => [h('p', { 'data-empty': '' }, 'No entries')] })
    expect(markup).toContain('data-empty=""')
    expect(markup).toContain('No entries')
  })

  it('forwards className', () => {
    const markup = render(
      { className: 'll-cls' },
      { default: () => [h('div', { 'data-row': '' })] },
    )
    expect(markup).toContain('ll-cls')
  })

  it('composes header, title, actions, and body as direct regions', () => {
    const markup = render({
      className: 'list-extra',
      children: [
        h(
          LeaderboardListHeader,
          { className: 'header-extra', dataMolId: 'ranking-header' },
          {
            default: () => [
              h(LeaderboardListTitle, {
                children: 'Leaderboard',
                className: 'title-extra',
                dataMolId: 'ranking-title',
              }),
              h(LeaderboardListActions, {
                children: 'This week',
                className: 'actions-extra',
                dataMolId: 'ranking-actions',
              }),
            ],
          },
        ),
        h(LeaderboardListBody, {
          children: 'Ada',
          className: 'body-extra',
          dataMolId: 'ranking-body',
        }),
      ],
    })
    const root = document.createElement('template')
    root.innerHTML = markup
    expect(root.content.querySelector('.stack.list-extra')).not.toBeNull()
    expect(root.content.querySelector('.list-extra > header.flex.header-extra')).not.toBeNull()
    expect(
      root.content.querySelector('header > h3.textSize.fontWeight.title-extra')?.textContent,
    ).toBe('Leaderboard')
    expect(
      root.content.querySelector('header > .actions-extra[data-mol-id="ranking-actions"]')
        ?.textContent,
    ).toBe('This week')
    expect(
      root.content.querySelector('.list-extra > .stack.body-extra[data-mol-id="ranking-body"]')
        ?.textContent,
    ).toBe('Ada')
  })

  it('renders a composed empty state beside legacy header content', () => {
    const markup = render(
      { title: 'Top players', actions: 'This week', emptyState: 'Legacy empty state' },
      {
        default: () => [
          h(LeaderboardListEmptyState, {
            children: 'No ranked players',
            className: 'empty-extra',
            dataMolId: 'ranking-empty',
          }),
        ],
      },
    )
    expect(markup).toMatch(/<\/h3>This week<\/header><div[^>]*>No ranked players<\/div><\/div>$/)
    expect(markup).toContain('Top players')
    expect(markup).toContain('class="empty-extra"')
    expect(markup).toContain('data-mol-id="ranking-empty"')
    expect(markup).not.toContain('Legacy empty state')
  })
})
