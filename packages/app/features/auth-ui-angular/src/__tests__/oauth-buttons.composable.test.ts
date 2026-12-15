// @vitest-environment jsdom
/**
 * Composability of `OAuthButtons`: the content a consumer projects under the
 * provider buttons, and the `className` it merges onto the root. The same tests
 * run against every framework's port (`check-framework-conformance` holds the
 * titles equal).
 *
 * @module
 */

// Register Angular's JIT compiler facade before the binding module loads — it
// pulls in partially compiled Angular libraries whose decorators need it —
// and bond the reference ClassMap + i18n provider the conformance kit uses.
import '@angular/compiler'
import '@molecule/app-framework-conformance/ui/setup'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { OAuthButtons } from '../index.js'
import { type RenderedFixture, renderFixture } from './render.js'

// `useOAuth` is hoisted so tests can vary the provider list.
const { mockUseOAuth } = vi.hoisted(() => ({ mockUseOAuth: vi.fn() }))

vi.mock('@molecule/app-angular', async (importOriginal) => ({
  // Every other binding export stays real; only the hook is mocked.
  ...(await importOriginal<object>()),
  useOAuth: mockUseOAuth,
}))

const fixtures: RenderedFixture[] = []

afterEach(async () => {
  for (const fixture of fixtures.splice(0)) await fixture.destroy()
  // Each test scripts the hook itself; a reset keeps one test's calls out of the next.
  mockUseOAuth.mockReset()
})

/** The content a consumer composes under the provider buttons. */
const EXTRA = '<span data-mol-id="oauth-extra">extra</span>'

/**
 * Mounts the row's host template with one provider and the given composed content.
 *
 * @param props - The props object the template reads as `p['name']`.
 * @param content - The markup projected between the row's tags.
 * @returns The rendered row (the component's host element).
 */
const mountRow = async (
  props: Record<string, unknown> = {},
  content = '',
): Promise<HTMLElement> => {
  mockUseOAuth.mockReturnValue({ providers: ['github'], redirect: () => {} })
  const fixture = await renderFixture(
    `<div mol-auth-oauth-buttons [oauthConfig]="p['oauthConfig']" [className]="p['className']">${content}</div>`,
    { oauthConfig: {}, ...props },
    [OAuthButtons],
  )
  fixtures.push(fixture)
  const root = fixture.host.querySelector<HTMLElement>('div[mol-auth-oauth-buttons]')
  if (!root) throw new Error('the OAuth row did not render')
  return root
}

/** An element's markup without Angular's structural comment anchors. */
const markupOf = (el: HTMLElement): string => el.outerHTML.replace(/<!--[^>]*-->/g, '')

describe('OAuthButtons composability', () => {
  it('renders children under the provider buttons, at the end of the row', async () => {
    const plain = markupOf(await mountRow())
    const composed = markupOf(await mountRow({}, EXTRA))
    // The same row, with the projected content inside the root under everything
    // the row rendered: no wrapper element, nothing else moved.
    expect(composed).toBe(plain.replace(/<\/div>$/, `${EXTRA}</div>`))
  })

  it('merges className onto the root element', async () => {
    const plain = [...(await mountRow()).classList]
    const merged = [...(await mountRow({ className: 'parity-cls' })).classList]
    // The component's own classes stay first; the caller's class is appended.
    expect(plain.length).toBeGreaterThan(0)
    expect(plain).not.toContain('parity-cls')
    expect(merged).toEqual([...plain, 'parity-cls'])
  })
})
