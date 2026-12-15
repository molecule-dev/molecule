// @vitest-environment jsdom
/**
 * Unit tests for the Solid `CollapsibleSection` and `ShowMore` — a port of
 * `@molecule/app-collapsible-section-react/src/__tests__/collapsible-section.test.tsx`:
 * the same behavioral assertions, rendered with Solid in jsdom and asserted on
 * the markup the components produce.
 *
 * @module
 */

import { createSignal, For, type JSX, onCleanup } from 'solid-js'
import { render } from 'solid-js/web'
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

// The i18n mock the React tests install for `@molecule/app-react`: `t`
// resolves to the inline English default.
vi.mock('@molecule/app-solid', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useTranslation: () => ({
    t: (_key: string, _values: unknown, opts?: { defaultValue?: string }) =>
      opts?.defaultValue ?? _key,
  }),
}))

const {
  CollapsibleSection,
  CollapsibleSectionActions,
  CollapsibleSectionBody,
  CollapsibleSectionHeader,
  CollapsibleSectionTitle,
  ShowMore,
} = await import('../index.js')

const disposers: Array<() => void> = []

afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose()
})

/** Renders a view with Solid's browser renderer and returns the container's markup. */
function mount(view: () => JSX.Element): string {
  const container = document.createElement('div')
  document.body.appendChild(container)
  disposers.push(render(view, container))
  return container.innerHTML
}

/** The body marker the React tests render as a `<p data-body>` child. */
const body = (): JSX.Element => <p data-body="">hidden body</p>

/** `initialCount` items, each marked with its index — the React tests' `<div data-item>`. */
const items = (count: number): JSX.Element[] =>
  Array.from({ length: count }, (_value, index) => (
    <div data-item={String(index)}>{`item-${index}`}</div>
  ))

describe('CollapsibleSection', () => {
  it('renders the title and starts collapsed', () => {
    const markup = mount(() => (
      <CollapsibleSection title="Key concepts">{body()}</CollapsibleSection>
    ))
    expect(markup).toContain('Key concepts')
    expect(markup).toContain('aria-expanded="false"')
    expect(markup).not.toContain('data-body=""')
  })

  it('renders the body when defaultExpanded is true', () => {
    const markup = mount(() => (
      <CollapsibleSection title="T" defaultExpanded={true}>
        {body()}
      </CollapsibleSection>
    ))
    expect(markup).toContain('aria-expanded="true"')
    expect(markup).toContain('data-body=""')
  })

  it('respects the controlled expanded prop', () => {
    const markup = mount(() => (
      <CollapsibleSection title="T" expanded={true}>
        {body()}
      </CollapsibleSection>
    ))
    expect(markup).toContain('data-body=""')
  })

  it('renders the badge and actions slots', () => {
    const markup = mount(() => (
      <CollapsibleSection
        title="T"
        badge={<span data-badge="" />}
        actions={<span data-actions="" />}
      />
    ))
    expect(markup).toContain('data-badge=""')
    expect(markup).toContain('data-actions=""')
  })

  it('renders the heading at the requested level', () => {
    const markup = mount(() => <CollapsibleSection title="T" level={2} />)
    expect(markup).toContain('<h2')
  })

  it('forwards className', () => {
    const markup = mount(() => <CollapsibleSection title="T" className="cs-cls" />)
    expect(markup).toContain('cs-cls')
  })

  it('suppresses the default indicator when indicator is null and renders a custom indicator node', () => {
    const none = mount(() => <CollapsibleSection title="T" indicator={null} />)
    expect(none).not.toContain('▸')
    expect(none).not.toContain('▾')

    const custom = mount(() => (
      <CollapsibleSection title="T" indicator={<span data-ind="">+</span>} />
    ))
    expect(custom).toContain('data-ind=""')
    expect(custom).toContain('+')
    expect(custom).not.toContain('▸')
  })

  it('renders a custom indicator via renderIndicator with the current expanded state', () => {
    const renderIndicator = (expanded: boolean): JSX.Element => (
      <span data-custom-ind={expanded ? 'open' : 'closed'}>{expanded ? '-' : '+'}</span>
    )
    const collapsed = mount(() => (
      <CollapsibleSection title="T" expanded={false} renderIndicator={renderIndicator} />
    ))
    expect(collapsed).toContain('data-custom-ind="closed"')
    expect(collapsed).not.toContain('▸')

    const expanded = mount(() => (
      <CollapsibleSection title="T" expanded={true} renderIndicator={renderIndicator} />
    ))
    expect(expanded).toContain('data-custom-ind="open"')
    expect(expanded).not.toContain('▾')
  })

  it('keeps children mounted with the hidden attribute when keepMounted is true', () => {
    const collapsed = mount(() => (
      <CollapsibleSection title="T" keepMounted={true}>
        <p data-body="">kept body</p>
      </CollapsibleSection>
    ))
    expect(collapsed).toContain('data-body=""')
    expect(collapsed).toContain('kept body')
    expect(collapsed).toContain('<div hidden="">')

    const expanded = mount(() => (
      <CollapsibleSection title="T" keepMounted={true} expanded={true}>
        <p data-body="">kept body</p>
      </CollapsibleSection>
    ))
    expect(expanded).toContain('data-body=""')
    expect(expanded).not.toContain('hidden=""')
  })

  it('composes children directly when legacy header props are omitted', () => {
    const markup = mount(() => (
      <CollapsibleSection className="custom-sec">
        <p data-composed="">Direct child</p>
      </CollapsibleSection>
    ))
    expect(markup).toContain('custom-sec')
    expect(markup).toContain('Direct child')
    expect(markup).not.toContain('<button')
  })

  it('renders compound sub-components CollapsibleSectionHeader, CollapsibleSectionTitle, CollapsibleSectionActions, and CollapsibleSectionBody', () => {
    const markup = mount(() => (
      <CollapsibleSection className="root-cls">
        <CollapsibleSectionHeader className="hdr-cls" dataMolId="hdr-id">
          <CollapsibleSectionTitle className="ttl-cls" dataMolId="ttl-id">
            Title
          </CollapsibleSectionTitle>
          <CollapsibleSectionActions className="act-cls" dataMolId="act-id">
            Act
          </CollapsibleSectionActions>
        </CollapsibleSectionHeader>
        <CollapsibleSectionBody className="body-cls" dataMolId="body-id">
          Body
        </CollapsibleSectionBody>
      </CollapsibleSection>
    ))
    expect(markup).toContain('hdr-cls')
    expect(markup).toContain('data-mol-id="hdr-id"')
    expect(markup).toContain('ttl-cls')
    expect(markup).toContain('data-mol-id="ttl-id"')
    expect(markup).toContain('Title')
    expect(markup).toContain('act-cls')
    expect(markup).toContain('data-mol-id="act-id"')
    expect(markup).toContain('Act')
    expect(markup).toContain('body-cls')
    expect(markup).toContain('data-mol-id="body-id"')
    expect(markup).toContain('Body')
  })
})

describe('ShowMore', () => {
  it('renders only the initialCount items by default', () => {
    const markup = mount(() => <ShowMore initialCount={3}>{items(5)}</ShowMore>)
    expect(markup).toContain('item-0')
    expect(markup).toContain('item-2')
    expect(markup).not.toContain('item-3')
  })

  it('renders a "Show N more" toggle when there are extra items', () => {
    const markup = mount(() => <ShowMore initialCount={3}>{items(5)}</ShowMore>)
    expect(markup).toContain('Show 2 more')
  })

  it('renders no toggle when all items fit within initialCount', () => {
    const markup = mount(() => <ShowMore initialCount={3}>{items(2)}</ShowMore>)
    expect(markup).not.toContain('Show')
  })

  it('forwards className', () => {
    const markup = mount(() => <ShowMore className="sm-cls">{items(2)}</ShowMore>)
    expect(markup).toContain('sm-cls')
  })

  it('counts items added through a <For> and drops the toggle when it shrinks', () => {
    const [values, setValues] = createSignal(['a', 'b', 'c', 'd'])
    const container = document.createElement('div')
    document.body.appendChild(container)
    disposers.push(
      render(
        () => (
          <ShowMore initialCount={3}>
            <For each={values()}>{(value) => <div data-item={value}>{value}</div>}</For>
          </ShowMore>
        ),
        container,
      ),
    )
    expect(container.textContent).toContain('Show 1 more')

    setValues(['a', 'b', 'c', 'd', 'e'])
    expect(container.textContent).toContain('Show 2 more')

    setValues(['a', 'b'])
    expect(container.textContent).not.toContain('Show')
    expect(container.querySelectorAll('[data-item]')).toHaveLength(2)

    setValues([])
    expect(container.querySelectorAll('[data-item]')).toHaveLength(0)
  })

  it('creates accessor items only in view, and expanding keeps row 0 instance', () => {
    const created: number[] = [0, 0, 0]
    const disposed: number[] = [0, 0, 0]
    const Row = (props: { index: number }): JSX.Element => {
      created[props.index]! += 1
      onCleanup(() => (disposed[props.index]! += 1))
      return <div data-row={props.index}>{props.index}</div>
    }
    const container = document.createElement('div')
    document.body.appendChild(container)
    disposers.push(
      render(
        () => (
          <ShowMore initialCount={1}>
            {[0, 1, 2].map((index) => () => <Row index={index} />)}
          </ShowMore>
        ),
        container,
      ),
    )
    expect(created).toEqual([1, 0, 0])
    const first = container.querySelector('[data-row="0"]')

    container.querySelector('button')!.click()
    expect(created).toEqual([1, 1, 1])
    expect(disposed).toEqual([0, 0, 0])
    expect(container.querySelector('[data-row="0"]')).toBe(first)

    container.querySelector('button')!.click()
    expect(disposed).toEqual([0, 1, 1])
    expect(container.querySelector('[data-row="0"]')).toBe(first)
  })
})
