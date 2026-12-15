import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'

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

const {
  LeaderboardList,
  LeaderboardListActions,
  LeaderboardListBody,
  LeaderboardListEmptyState,
  LeaderboardListHeader,
  LeaderboardListTitle,
} = await import('../index.js')

const html = (el: Parameters<typeof renderToStaticMarkup>[0]): string => renderToStaticMarkup(el)

describe('LeaderboardList', () => {
  it('renders its children', () => {
    const markup = html(
      createElement(LeaderboardList, {
        children: [
          createElement('div', { key: 'a', 'data-row': 'a' }),
          createElement('div', { key: 'b', 'data-row': 'b' }),
        ],
      }),
    )
    expect(markup).toContain('data-row="a"')
    expect(markup).toContain('data-row="b"')
  })

  it('renders the title and actions when present and omits the header otherwise', () => {
    const withHeader = html(
      createElement(LeaderboardList, {
        children: createElement('div', { 'data-row': '' }),
        title: 'Top players',
        actions: createElement('button', { 'data-actions': '' }),
      }),
    )
    expect(withHeader).toContain('Top players')
    expect(withHeader).toContain('data-actions=""')
    const without = html(
      createElement(LeaderboardList, { children: createElement('div', { 'data-row': '' }) }),
    )
    expect(without).not.toContain('<header')
  })

  it('renders the emptyState when there are no children', () => {
    const markup = html(
      createElement(LeaderboardList, {
        children: null,
        emptyState: createElement('p', { 'data-empty': '' }, 'No entries'),
      }),
    )
    expect(markup).toContain('data-empty=""')
    expect(markup).toContain('No entries')
  })

  it('forwards className', () => {
    const markup = html(
      createElement(LeaderboardList, {
        children: createElement('div', { 'data-row': '' }),
        className: 'll-cls',
      }),
    )
    expect(markup).toContain('ll-cls')
  })

  it('composes header, title, actions, and body as direct regions', () => {
    const markup = html(
      <LeaderboardList className="list-extra">
        <LeaderboardListHeader className="header-extra" dataMolId="ranking-header">
          <LeaderboardListTitle className="title-extra" dataMolId="ranking-title">
            Leaderboard
          </LeaderboardListTitle>
          <LeaderboardListActions className="actions-extra" dataMolId="ranking-actions">
            This week
          </LeaderboardListActions>
        </LeaderboardListHeader>
        <LeaderboardListBody className="body-extra" dataMolId="ranking-body">
          Ada
        </LeaderboardListBody>
      </LeaderboardList>,
    )
    expect(markup).toMatch(/^<div[^>]*class="stack list-extra"[^>]*><header/)
    expect(markup).toMatch(/<header[^>]*class="flex header-extra"[^>]*>/)
    expect(markup).toContain('data-mol-id="ranking-title">Leaderboard</h3>')
    expect(markup).toContain('class="textSize fontWeight title-extra"')
    expect(markup).toContain('data-mol-id="ranking-actions">This week</div>')
    expect(markup).toContain('class="actions-extra"')
    expect(markup).toMatch(/<\/header><div[^>]*class="stack body-extra"[^>]*>Ada<\/div><\/div>$/)
  })

  it('renders a composed empty state beside legacy header content', () => {
    const markup = html(
      <LeaderboardList title="Top players" actions="This week" emptyState="Legacy empty state">
        <LeaderboardListEmptyState className="empty-extra" dataMolId="ranking-empty">
          No ranked players
        </LeaderboardListEmptyState>
      </LeaderboardList>,
    )
    expect(markup).toMatch(/<\/h3>This week<\/header><div[^>]*>No ranked players<\/div><\/div>$/)
    expect(markup).toContain('Top players')
    expect(markup).toContain('class="empty-extra"')
    expect(markup).toContain('data-mol-id="ranking-empty"')
    expect(markup).not.toContain('Legacy empty state')
  })
})
