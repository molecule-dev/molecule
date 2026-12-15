// @vitest-environment jsdom
import type { ReactNode } from 'react'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

// `getClassMap()` → a Proxy: every access yields its key as a token — callable
// for method-style props (`cm.stack(6)`) and also usable bare (`cm.flex1`).
// `cn(...)` joins tokens, calling any function-valued args first.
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

// `Card` is the only `@molecule/app-ui-react` dependency — stub it to a
// <div data-card> that forwards data-mol-id + className + children.
vi.mock('@molecule/app-ui-react', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  Card: ({
    children,
    className,
    ['data-mol-id']: molId,
  }: {
    children?: ReactNode
    className?: string
    'data-mol-id'?: string
  }) => createElement('div', { 'data-card': '', 'data-mol-id': molId, className }, children),
}))

const { SettingsContent } = await import('../SettingsContent.js')
const { SettingsLayout } = await import('../SettingsLayout.js')
const {
  SettingsSection,
  SettingsSectionDescription,
  SettingsSectionFooter,
  SettingsSectionHeader,
  SettingsSectionTitle,
} = await import('../SettingsSection.js')
const { SettingsSidebar } = await import('../SettingsSidebar.js')
import type { SettingsSidebarItem } from '../SettingsSidebar.js'

const html = (el: Parameters<typeof renderToStaticMarkup>[0]): string => renderToStaticMarkup(el)

describe('SettingsContent', () => {
  it('renders its children', () => {
    const markup = html(
      createElement(SettingsContent, { children: createElement('div', { 'data-c': '' }) }),
    )
    expect(markup).toContain('data-c=""')
  })

  it('forwards className', () => {
    const markup = html(createElement(SettingsContent, { children: 'x', className: 'ct-cls' }))
    expect(markup).toContain('ct-cls')
  })
})

describe('SettingsLayout', () => {
  it('renders the sidebar slot', () => {
    const markup = html(
      createElement(SettingsLayout, {
        sidebar: createElement('div', { 'data-sidebar': '' }),
        children: null,
      }),
    )
    expect(markup).toContain('data-sidebar=""')
  })

  it('renders the content children', () => {
    const markup = html(
      createElement(SettingsLayout, {
        sidebar: null,
        children: createElement('div', { 'data-content': '' }),
      }),
    )
    expect(markup).toContain('data-content=""')
  })

  it('renders the header when given and omits it otherwise', () => {
    const withHeader = html(
      createElement(SettingsLayout, {
        sidebar: null,
        children: null,
        header: createElement('div', { 'data-header': '' }),
      }),
    )
    expect(withHeader).toContain('data-header=""')
    const without = html(createElement(SettingsLayout, { sidebar: null, children: null }))
    expect(without).not.toContain('data-header')
  })

  it('sets data-mol-id and forwards className on the outer wrapper', () => {
    const markup = html(
      createElement(SettingsLayout, {
        sidebar: null,
        children: null,
        dataMolId: 'settings-x',
        className: 'lay-cls',
      }),
    )
    expect(markup).toContain('data-mol-id="settings-x"')
    expect(markup).toContain('lay-cls')
  })

  it('omits the aside column when sidebar is omitted', () => {
    const withoutSidebar = html(
      createElement(SettingsLayout, {
        children: createElement('div', { 'data-content': '' }),
      }),
    )
    expect(withoutSidebar).not.toContain('<aside')
    expect(withoutSidebar).toContain('<main')
    expect(withoutSidebar).toContain('data-content=""')

    const withSidebar = html(
      createElement(SettingsLayout, {
        sidebar: createElement('div', { 'data-sidebar': '' }),
        children: createElement('div', { 'data-content': '' }),
      }),
    )
    expect(withSidebar).toContain('<aside')
    expect(withSidebar).toContain('data-sidebar=""')
  })
})

describe('SettingsSection', () => {
  it('renders the title inside an <h2>', () => {
    const markup = html(createElement(SettingsSection, { title: 'Profile', children: null }))
    expect(markup).toContain('<h2')
    expect(markup).toContain('Profile')
  })

  it('renders the description when present and omits it otherwise', () => {
    const withDesc = html(
      createElement(SettingsSection, { title: 'T', description: 'desc-x', children: null }),
    )
    expect(withDesc).toContain('desc-x')
    const without = html(createElement(SettingsSection, { title: 'T', children: null }))
    expect(without).not.toContain('<p')
  })

  it('renders its children', () => {
    const markup = html(
      createElement(SettingsSection, {
        title: 'T',
        children: createElement('div', { 'data-body': '' }),
      }),
    )
    expect(markup).toContain('data-body=""')
  })

  it('renders the footer when present and omits it otherwise', () => {
    const withFooter = html(
      createElement(SettingsSection, {
        title: 'T',
        children: null,
        footer: createElement('button', { 'data-footer': '' }),
      }),
    )
    expect(withFooter).toContain('data-footer=""')
    expect(withFooter).toContain('<footer')
    const without = html(createElement(SettingsSection, { title: 'T', children: null }))
    expect(without).not.toContain('<footer')
  })

  it('sets data-mol-id and forwards className onto the Card', () => {
    const markup = html(
      createElement(SettingsSection, {
        title: 'T',
        children: null,
        dataMolId: 'sec-x',
        className: 'sec-cls',
      }),
    )
    expect(markup).toContain('data-mol-id="sec-x"')
    expect(markup).toContain('sec-cls')
  })

  it('supports composing with compound section sub-components without legacy slot props', () => {
    const markup = html(
      createElement(
        SettingsSection,
        { className: 'composed-sec', dataMolId: 'composed-x' },
        createElement(
          SettingsSectionHeader,
          { className: 'hdr-cls', dataMolId: 'hdr-id' },
          createElement(
            SettingsSectionTitle,
            { className: 'ttl-cls', dataMolId: 'ttl-id' },
            'API Keys',
          ),
          createElement(
            SettingsSectionDescription,
            { className: 'dsc-cls', dataMolId: 'dsc-id' },
            'Manage workspace keys.',
          ),
        ),
        createElement('div', { 'data-body': '' }, 'Body content'),
        createElement(
          SettingsSectionFooter,
          { className: 'ftr-cls', dataMolId: 'ftr-id' },
          createElement('button', { type: 'button', 'data-save': '' }, 'Save'),
        ),
      ),
    )
    expect(markup).toContain('composed-sec')
    expect(markup).toContain('data-mol-id="composed-x"')
    expect(markup).toMatch(/<header[^>]*data-mol-id="hdr-id"[^>]*class="[^"]*hdr-cls/)
    expect(markup).toMatch(
      /<h2[^>]*data-mol-id="ttl-id"[^>]*class="[^"]*ttl-cls[^>]*>API Keys<\/h2>/,
    )
    expect(markup).toMatch(
      /<p[^>]*data-mol-id="dsc-id"[^>]*class="[^"]*dsc-cls[^>]*>Manage workspace keys.<\/p>/,
    )
    expect(markup).toContain('data-body=""')
    expect(markup).toMatch(/<footer[^>]*data-mol-id="ftr-id"[^>]*class="[^"]*ftr-cls/)
    expect(markup).toContain('data-save=""')
    expect(markup.match(/<header\b/g)).toHaveLength(1)
    expect(markup.match(/<footer\b/g)).toHaveLength(1)
  })
})

describe('SettingsSidebar', () => {
  const items: SettingsSidebarItem[] = [
    { id: 'profile', label: 'Profile' },
    { id: 'billing', label: 'Billing' },
  ]

  it('renders every item label', () => {
    const markup = html(
      createElement(SettingsSidebar, { items, activeId: 'profile', onSelect: () => {} }),
    )
    expect(markup).toContain('Profile')
    expect(markup).toContain('Billing')
  })

  it('renders item icons', () => {
    const markup = html(
      createElement(SettingsSidebar, {
        items: [{ id: 'a', label: 'A', icon: createElement('i', { 'data-icon': '' }) }],
        activeId: 'a',
        onSelect: () => {},
      }),
    )
    expect(markup).toContain('data-icon=""')
  })

  it('marks only the active item with aria-current="page"', () => {
    const markup = html(
      createElement(SettingsSidebar, { items, activeId: 'billing', onSelect: () => {} }),
    )
    expect(markup.match(/aria-current="page"/g) ?? []).toHaveLength(1)
  })

  it('renders the footer when given', () => {
    const markup = html(
      createElement(SettingsSidebar, {
        items,
        activeId: 'profile',
        onSelect: () => {},
        footer: createElement('div', { 'data-footer': '' }),
      }),
    )
    expect(markup).toContain('data-footer=""')
  })

  it('labels the nav region "Settings" and forwards className', () => {
    const markup = html(
      createElement(SettingsSidebar, {
        items,
        activeId: 'profile',
        onSelect: () => {},
        className: 'sb-cls',
      }),
    )
    expect(markup).toContain('aria-label="Settings"')
    expect(markup).toContain('sb-cls')
  })

  it('renders items with href as anchors and allows omitting onSelect', () => {
    const linkItems: SettingsSidebarItem[] = [
      { id: 'profile', label: 'Profile', href: '/settings/profile' },
      { id: 'billing', label: 'Billing', href: '/settings/billing' },
    ]
    const markup = html(
      createElement(SettingsSidebar, {
        items: linkItems,
        activeId: 'profile',
      }),
    )
    expect(markup).toContain('<a ')
    expect(markup).toContain('href="/settings/profile"')
    expect(markup).toContain('href="/settings/billing"')
    expect(markup.match(/aria-current="page"/g) ?? []).toHaveLength(1)
    expect(markup).not.toContain('<button')
  })

  it('calls onSelect when clicking an item with href', async () => {
    const onSelect = vi.fn()
    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)
    await act(async () => {
      root.render(
        createElement(SettingsSidebar, {
          items: [
            { id: 'profile', label: 'Profile', href: '#profile' },
            { id: 'billing', label: 'Billing', href: '#billing' },
          ],
          activeId: 'profile',
          onSelect,
        }),
      )
    })
    const link = host.querySelector<HTMLAnchorElement>('a[href="#billing"]')
    expect(link).not.toBeNull()
    await act(async () => {
      link?.click()
    })
    expect(onSelect).toHaveBeenCalledWith('billing')
    await act(async () => root.unmount())
    host.remove()
  })

  it('renders custom children inside the sidebar nav', () => {
    const markup = html(
      createElement(
        SettingsSidebar,
        { items, activeId: 'profile', onSelect: () => {} },
        createElement('a', { href: '/help', 'data-custom-nav': '' }, 'Help'),
      ),
    )
    expect(markup).toContain('Profile')
    expect(markup).toContain('data-custom-nav=""')
    expect(markup).toContain('Help')
  })
})
