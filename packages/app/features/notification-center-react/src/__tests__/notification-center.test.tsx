import type { ReactNode } from 'react'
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

vi.mock('@molecule/app-react', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useTranslation: () => ({
    t: (_key: string, _values: unknown, opts?: { defaultValue?: string }) =>
      opts?.defaultValue ?? _key,
  }),
}))

const buttonCalls: Array<Record<string, unknown>> = []

vi.mock('@molecule/app-ui-react', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  Button: (props: Record<string, unknown> & { children?: ReactNode }) => {
    buttonCalls.push(props)
    return createElement(
      'button',
      { 'data-button': '', 'data-mol-id': props['data-mol-id'] },
      props.children,
    )
  },
  Alert: ({ children, status }: { children?: ReactNode; status?: string }) =>
    createElement('div', { 'data-alert': status ?? '' }, children),
}))

const { NotificationCenter } = await import('../NotificationCenter.js')

const html = (el: Parameters<typeof renderToStaticMarkup>[0]): string => renderToStaticMarkup(el)

const items = [
  { id: '1', title: 'New comment', body: 'on your post', timestamp: '2m', read: false },
  { id: '2', title: 'Build passed', read: true },
]

describe('NotificationCenter', () => {
  it('renders children between the list and footer in the styled panel', () => {
    const markup = html(
      createElement(
        NotificationCenter,
        { items, onViewAll: () => {}, className: 'custom' },
        createElement('b', null, 'More'),
      ),
    )
    expect(markup).toContain('class="stack custom"')
    expect(markup).toContain('</ul><b>More</b><footer')
  })

  it('keeps the empty state visible beside composed panel content', () => {
    const markup = html(
      createElement(
        NotificationCenter,
        { items: [], emptyState: '' },
        createElement('b', null, 'More'),
      ),
    )
    expect(markup).toContain('No notifications</div><b>More</b>')
  })

  it('renders the default title and a custom title', () => {
    expect(html(createElement(NotificationCenter, { items }))).toContain('Notifications')
    expect(html(createElement(NotificationCenter, { items, title: 'Alerts' }))).toContain('Alerts')
  })

  it('renders an item per notification with title and body', () => {
    const markup = html(createElement(NotificationCenter, { items }))
    expect(markup).toContain('New comment')
    expect(markup).toContain('on your post')
    expect(markup).toContain('Build passed')
  })

  it('renders the unread dot + tint only on unread items', () => {
    const markup = html(createElement(NotificationCenter, { items }))
    // one unread item → one tinted row and one dot
    expect(markup.split('bgPrimarySubtle').length - 1).toBe(1)
    expect(markup.split('roundedFull').length - 1).toBe(1)
    expect(markup).not.toContain('rgba(96')
  })

  it("an unread row is tinted with the theme's primary, not a fixed colour", () => {
    const markup = html(createElement(NotificationCenter, { items }))
    // the theme token, not an inline background
    expect(markup).toContain('bgPrimarySubtle')
    expect(markup).not.toContain('background:')
    // a read row is unchanged: no tint
    const read = html(
      createElement(NotificationCenter, {
        items: [{ id: '2', title: 'Build passed', read: true }],
      }),
    )
    expect(read).not.toContain('bgPrimarySubtle')
  })

  it('an unread row announces Unread to screen readers', () => {
    const markup = html(createElement(NotificationCenter, { items }))
    // the sr-only label through t(), announced before the title
    expect(markup).toContain('srOnly')
    expect(markup).toContain('Unread')
    // absent on a read row
    const read = html(
      createElement(NotificationCenter, {
        items: [{ id: '2', title: 'Build passed', read: true }],
      }),
    )
    expect(read).not.toContain('srOnly')
    expect(read).not.toContain('Unread')
  })

  it('renders the default empty message when there are no items', () => {
    const markup = html(createElement(NotificationCenter, { items: [] }))
    expect(markup).toContain('No notifications')
  })

  it('renders a custom emptyState when supplied', () => {
    const markup = html(
      createElement(NotificationCenter, {
        items: [],
        emptyState: createElement('p', { 'data-empty': '' }, 'All caught up'),
      }),
    )
    expect(markup).toContain('data-empty=""')
  })

  it('renders mark-all-read and view-all only when their handlers + items exist', () => {
    const full = html(
      createElement(NotificationCenter, { items, onMarkAllRead: () => {}, onViewAll: () => {} }),
    )
    expect(full).toContain('Mark all as read')
    expect(full).toContain('View all')
    const empty = html(
      createElement(NotificationCenter, {
        items: [],
        onMarkAllRead: () => {},
        onViewAll: () => {},
      }),
    )
    expect(empty).not.toContain('Mark all as read')
    expect(empty).not.toContain('View all')
  })

  it('forwards className', () => {
    const markup = html(createElement(NotificationCenter, { items, className: 'ncn-cls' }))
    expect(markup).toContain('ncn-cls')
  })

  describe('error banner (lastError)', () => {
    it('renders no banner when lastError is unset', () => {
      const markup = html(createElement(NotificationCenter, { items }))
      expect(markup).not.toContain('data-alert')
    })

    it('renders an error banner with retry text when lastError is set, even though items are already loaded', () => {
      const markup = html(
        createElement(NotificationCenter, { items, lastError: new Error('Network error') }),
      )
      expect(markup).toContain('data-alert="error"')
      expect(markup).toContain('Could not load notifications.')
      expect(markup).toContain('Retry')
      // The banner must not replace the (stale-but-populated) list.
      expect(markup).toContain('New comment')
      expect(markup).toContain('Build passed')
    })

    it('renders the banner alongside the empty state when there are no items yet', () => {
      const markup = html(
        createElement(NotificationCenter, { items: [], lastError: new Error('boom') }),
      )
      expect(markup).toContain('data-alert="error"')
      expect(markup).toContain('No notifications')
    })

    it('clicking the retry button invokes onRetry (wired to refresh())', () => {
      buttonCalls.length = 0
      const onRetry = vi.fn()
      html(createElement(NotificationCenter, { items, lastError: new Error('x'), onRetry }))

      const retryButton = buttonCalls.find((p) => p['data-mol-id'] === 'notification-center-retry')
      expect(retryButton).toBeDefined()
      expect(typeof retryButton?.onClick).toBe('function')
      ;(retryButton!.onClick as () => void)()

      expect(onRetry).toHaveBeenCalledOnce()
    })
  })
})
