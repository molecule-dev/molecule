// @vitest-environment jsdom
/**
 * Unit tests for the Solid `DetailHeader` — a port of
 * `@molecule/app-detail-header-react/src/__tests__/detail-header.test.tsx`:
 * the same behavioral assertions, rendered with Solid in jsdom and asserted
 * on the markup the component produces.
 *
 * @module
 */

import type { JSX } from 'solid-js'
import { render } from 'solid-js/web'
import { afterEach, describe, expect, it, vi } from 'vitest'

// Proxy ClassMap echoing each accessed member back as its token (e.g. `page`),
// so tests can assert which cm.* class was applied without a real bond — the
// same mock the React package's own tests use.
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
  DetailHeader,
  DetailHeaderActions,
  DetailHeaderMain,
  DetailHeaderMeta,
  DetailHeaderSubtitle,
  DetailHeaderTitle,
} = await import('../DetailHeader.jsx')

const disposers: Array<() => void> = []

afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose()
})

/** Render with Solid's browser renderer and return the wrapper element. */
function mount(view: () => JSX.Element): HTMLElement {
  const container = document.createElement('div')
  document.body.appendChild(container)
  disposers.push(render(view, container))
  return container
}

describe('DetailHeader', () => {
  it('renders the title inside an <h1>', () => {
    const container = mount(() => <DetailHeader title="Invoice #42" />)
    expect(container.innerHTML).toContain('<h1')
    expect(container.innerHTML).toContain('Invoice #42')
  })

  it('renders the subtitle when present and omits it otherwise', () => {
    expect(mount(() => <DetailHeader title="T" subtitle="due soon" />).innerHTML).toContain(
      'due soon',
    )
    expect(mount(() => <DetailHeader title="T" />).innerHTML).not.toContain('<p')
  })

  it('renders the leading, status, search, and actions slots', () => {
    const container = mount(() => (
      <DetailHeader
        title="T"
        leading={<span data-leading="" />}
        status={<span data-status="" />}
        search={<span data-search="" />}
        actions={<span data-actions="" />}
      />
    ))
    expect(container.innerHTML).toContain('data-leading=""')
    expect(container.innerHTML).toContain('data-status=""')
    expect(container.innerHTML).toContain('data-search=""')
    expect(container.innerHTML).toContain('data-actions=""')
  })

  it('renders the meta row when present and omits it otherwise', () => {
    const withMeta = mount(() => <DetailHeader title="T" meta={<span data-meta="" />} />)
    expect(withMeta.innerHTML).toContain('data-meta=""')
    expect(mount(() => <DetailHeader title="T" />).innerHTML).not.toContain('data-meta')
  })

  it('applies the sticky inline style only when sticky is set', () => {
    expect(mount(() => <DetailHeader title="T" sticky />).innerHTML).toContain('position: sticky')
    expect(mount(() => <DetailHeader title="T" />).innerHTML).not.toContain('position: sticky')
  })

  it('sets data-mol-id and forwards className', () => {
    const container = mount(() => <DetailHeader title="T" dataMolId="dh-x" className="dh-cls" />)
    expect(container.innerHTML).toContain('data-mol-id="dh-x"')
    expect(container.innerHTML).toContain('dh-cls')
  })

  it('composes freely with children and compound sub-components without legacy title prop', () => {
    const container = mount(() => (
      <DetailHeader className="composed-hdr">
        <DetailHeaderMain>
          <DetailHeaderTitle>Project Beta</DetailHeaderTitle>
          <DetailHeaderSubtitle>Updated now</DetailHeaderSubtitle>
          <DetailHeaderActions>
            <button type="button" data-act="">
              Save
            </button>
          </DetailHeaderActions>
        </DetailHeaderMain>
        <DetailHeaderMeta>
          <span data-chip="">Core</span>
        </DetailHeaderMeta>
      </DetailHeader>
    ))
    expect(container.innerHTML).toContain('composed-hdr')
    expect(container.innerHTML).toContain('Project Beta')
    expect(container.innerHTML).toContain('Updated now')
    expect(container.innerHTML).toContain('data-act=""')
    expect(container.innerHTML).toContain('data-chip=""')
    expect(container.innerHTML.match(/<h1/g)?.length).toBe(1)
  })

  it('merges className and forwards dataMolId on compound sub-components', () => {
    const container = mount(() => (
      <DetailHeader>
        <DetailHeaderMain className="main-cls" dataMolId="dh-main">
          <DetailHeaderTitle className="ttl-cls" dataMolId="dh-ttl">
            T
          </DetailHeaderTitle>
          <DetailHeaderSubtitle className="sub-cls" dataMolId="dh-sub">
            S
          </DetailHeaderSubtitle>
          <DetailHeaderActions className="act-cls" dataMolId="dh-act">
            A
          </DetailHeaderActions>
        </DetailHeaderMain>
        <DetailHeaderMeta className="meta-cls" dataMolId="dh-meta">
          M
        </DetailHeaderMeta>
      </DetailHeader>
    ))
    expect(container.innerHTML).toContain('main-cls')
    expect(container.innerHTML).toContain('data-mol-id="dh-main"')
    expect(container.innerHTML).toContain('ttl-cls')
    expect(container.innerHTML).toContain('data-mol-id="dh-ttl"')
    expect(container.innerHTML).toContain('sub-cls')
    expect(container.innerHTML).toContain('data-mol-id="dh-sub"')
    expect(container.innerHTML).toContain('act-cls')
    expect(container.innerHTML).toContain('data-mol-id="dh-act"')
    expect(container.innerHTML).toContain('meta-cls')
    expect(container.innerHTML).toContain('data-mol-id="dh-meta"')
  })
})
