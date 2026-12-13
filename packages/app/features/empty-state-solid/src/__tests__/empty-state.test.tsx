// @vitest-environment jsdom
/**
 * Unit tests for the Solid `EmptyState` and `CtaCard` — a port of
 * `@molecule/app-empty-state-react/src/__tests__/empty-state.test.tsx`: the
 * same behavioral assertions, rendered with Solid in jsdom.
 *
 * @module
 */

import type { JSX } from 'solid-js'
import { render } from 'solid-js/web'
import { afterEach, describe, expect, it, vi } from 'vitest'

// A ClassMap proxy echoing each accessed member back as its token (e.g.
// `textCenter`), so tests can assert which cm.* class was applied without a
// real bond — the same mock the React package's own tests use.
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
        return (...args: unknown[]) =>
          args.length > 0 && args.every((a) => typeof a === 'string' || typeof a === 'number')
            ? `${token}(${args.join(',')})`
            : token
      },
    }
    return new Proxy({}, handler)
  },
}))

const { CtaCard } = await import('../CtaCard.jsx')
const { EmptyState } = await import('../EmptyState.jsx')

const disposers: Array<() => void> = []

afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose()
  document.body.innerHTML = ''
})

/**
 * Render with Solid's browser renderer and dispose after the test.
 *
 * @param view - The view to mount.
 * @returns The container element.
 */
function mount(view: () => JSX.Element): HTMLElement {
  const container = document.createElement('div')
  document.body.appendChild(container)
  disposers.push(render(view, container))
  return container
}

describe('EmptyState', () => {
  it('renders the title inside an <h3>', () => {
    const markup = mount(() => <EmptyState title="No comments yet" />).innerHTML
    expect(markup).toContain('<h3')
    expect(markup).toContain('No comments yet')
  })

  it('renders the icon badge when an icon is given and omits it otherwise', () => {
    const withIcon = mount(() => <EmptyState title="T" icon={<i data-icon="" />} />).innerHTML
    expect(withIcon).toContain('data-icon=""')
    const without = mount(() => <EmptyState title="T" />).innerHTML
    expect(without).not.toContain('data-icon')
  })

  it('renders the description when present and omits it otherwise', () => {
    expect(mount(() => <EmptyState title="T" description="desc-x" />).innerHTML).toContain('desc-x')
    expect(mount(() => <EmptyState title="T" />).innerHTML).not.toContain('<p')
  })

  it('renders the action node', () => {
    const markup = mount(() => <EmptyState title="T" action={<button data-act="" />} />).innerHTML
    expect(markup).toContain('data-act=""')
  })

  it('sets data-mol-id and forwards className + iconWrapperClassName', () => {
    const markup = mount(() => (
      <EmptyState
        title="T"
        icon={<i />}
        dataMolId="empty-x"
        className="es-cls"
        iconWrapperClassName="icon-cls"
      />
    )).innerHTML
    expect(markup).toContain('data-mol-id="empty-x"')
    expect(markup).toContain('es-cls')
    expect(markup).toContain('icon-cls')
  })

  it('applies compact spacing and typography for size="sm"', () => {
    const markup = mount(() => (
      <EmptyState
        title="Small empty"
        description="No items here"
        icon={<i data-icon="" />}
        action={<button>Add</button>}
        size="sm"
      />
    )).innerHTML
    expect(markup).toContain('sp(p,4)')
    expect(markup).toContain('w(8)')
    expect(markup).toContain('h(8)')
    expect(markup).toContain('sp(mb,2)')
    expect(markup).toContain('textSize(sm)')
    expect(markup).toContain('fontWeight(semibold)')
    expect(markup).toContain('sp(mb,1)')
    expect(markup).toContain('sp(mb,3)')
    const withoutAction = mount(() => (
      <EmptyState title="Small" description="No items" size="sm" />
    )).innerHTML
    expect(withoutAction).toContain('sp(mb,0)')
  })

  it('applies medium spacing and typography for size="md"', () => {
    const markup = mount(() => (
      <EmptyState
        title="Medium empty"
        description="No items here"
        icon={<i data-icon="" />}
        action={<button>Add</button>}
        size="md"
      />
    )).innerHTML
    expect(markup).toContain('sp(p,6)')
    expect(markup).toContain('w(12)')
    expect(markup).toContain('h(12)')
    expect(markup).toContain('sp(mb,4)')
    expect(markup).toContain('textSize(lg)')
    expect(markup).toContain('fontWeight(semibold)')
    expect(markup).toContain('sp(mb,1)')
    const withoutAction = mount(() => (
      <EmptyState title="Medium" description="No items" size="md" />
    )).innerHTML
    expect(withoutAction).toContain('sp(mb,0)')
  })

  it('renders the requested heading element when headingLevel is set', () => {
    const markup = mount(() => <EmptyState title="Section empty" headingLevel={2} />).innerHTML
    expect(markup).toContain('<h2')
    expect(markup).toContain('Section empty')
    expect(markup).not.toContain('<h3')
  })
})

describe('CtaCard', () => {
  it('renders the title inside an <h3>', () => {
    const markup = mount(() => <CtaCard title="Connect your bank" />).innerHTML
    expect(markup).toContain('<h3')
    expect(markup).toContain('Connect your bank')
  })

  it('renders the eyebrow when present and omits it otherwise', () => {
    expect(mount(() => <CtaCard title="T" eyebrow="NEW" />).innerHTML).toContain('NEW')
    expect(mount(() => <CtaCard title="T" />).innerHTML).not.toContain('NEW')
  })

  it('renders the description when present and omits it otherwise', () => {
    expect(mount(() => <CtaCard title="T" description="desc-x" />).innerHTML).toContain('desc-x')
    expect(mount(() => <CtaCard title="T" />).innerHTML).not.toContain('<p')
  })

  it('renders the action node when present and omits it otherwise', () => {
    const withAction = mount(() => <CtaCard title="T" action={<button data-act="" />} />).innerHTML
    expect(withAction).toContain('data-act=""')
    expect(mount(() => <CtaCard title="T" />).innerHTML).not.toContain('data-act')
  })

  it('renders the media slot when present and omits it otherwise', () => {
    const withMedia = mount(() => <CtaCard title="T" media={<img data-media="" />} />).innerHTML
    expect(withMedia).toContain('data-media=""')
    expect(mount(() => <CtaCard title="T" />).innerHTML).not.toContain('data-media')
  })

  it('sets data-mol-id and forwards className', () => {
    const markup = mount(() => (
      <CtaCard title="T" dataMolId="cta-x" className="cta-cls" />
    )).innerHTML
    expect(markup).toContain('data-mol-id="cta-x"')
    expect(markup).toContain('cta-cls')
  })
})
