// @vitest-environment jsdom
/**
 * Unit tests for the Solid `StatusBadge` / `StatusPill` — ports of
 * `@molecule/app-status-badge-react/src/__tests__/status-badge.test.tsx`:
 * the same behavioral assertions, rendered with Solid in jsdom and asserted on
 * the markup the components produce.
 *
 * @module
 */

import type { JSX } from 'solid-js'
import { afterEach, describe, expect, it, vi } from 'vitest'

// A ClassMap proxy: `cn(...)` joins tokens (calling function-valued args
// first) and every member gets a `cm-` token, with `badge({ variant })`
// naming its argument (`cm-badge-success`) — the same mock the React suite
// installs. Every token handed out is recorded: a class in the markup that is
// not one of them was written by the component itself, which `ownClasses`
// finds.
const given = vi.hoisted(() => new Set<string>())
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
        if (prop === 'badge') {
          return (opts?: { variant?: string }) => {
            const token = `cm-badge-${opts?.variant ?? 'default'}`
            given.add(token)
            return token
          }
        }
        const token = `cm-${String(prop)}`
        given.add(token)
        return (..._args: unknown[]) => token
      },
    }
    return new Proxy({}, handler)
  },
}))

// The `<Badge>` marker the React suite mocks `@molecule/app-ui-react` with.
vi.mock('@molecule/app-ui-solid', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  Badge: (props: { children?: JSX.Element; color?: string; className?: string }) => (
    <span data-badge="" data-color={props.color} class={props.className}>
      {props.children}
    </span>
  ),
}))

import { render } from 'solid-js/web'

const { StatusBadge } = await import('../StatusBadge.jsx')
const { StatusPill } = await import('../StatusPill.jsx')

/** Every class token the markup carries, in document order. */
function classTokens(markup: string): string[] {
  return Array.from(markup.matchAll(/\sclass="([^"]*)"/g)).flatMap(([, value]) =>
    value.split(/\s+/),
  )
}

/**
 * The distinct class tokens the markup carries that the ClassMap never gave, in order: with the
 * echoing ClassMap every `cm.*` call comes back as a member's name, so each of these the component
 * wrote itself.
 */
function ownClasses(markup: string): string[] {
  return Array.from(new Set(classTokens(markup).filter((token) => token && !given.has(token))))
}

const disposers: Array<() => void> = []

afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose()
})

/**
 * Renders a view with Solid's browser renderer and returns its container.
 *
 * @param view - The view thunk.
 * @returns The container element.
 */
function mount(view: () => JSX.Element): HTMLElement {
  const container = document.createElement('div')
  document.body.appendChild(container)
  disposers.push(render(view, container))
  return container
}

describe('StatusBadge', () => {
  it('renders the ui-appearance Badge by default with the kind-mapped color', () => {
    const container = mount(() => <StatusBadge kind="success">Open</StatusBadge>)
    expect(container.innerHTML).toContain('data-badge=""')
    expect(container.innerHTML).toContain('data-color="success"')
    expect(container.innerHTML).toContain('Open')
  })

  it('maps the neutral kind to the secondary Badge color', () => {
    const container = mount(() => <StatusBadge kind="neutral">Archived</StatusBadge>)
    expect(container.innerHTML).toContain('data-color="secondary"')
  })

  it('renders a plain <span> pill (no Badge) for the uppercase-pill appearance', () => {
    const container = mount(() => (
      <StatusBadge kind="error" appearance="uppercase-pill">
        Failed
      </StatusBadge>
    ))
    expect(container.innerHTML).not.toContain('data-badge')
    expect(container.innerHTML).toContain('cm-uppercase')
    expect(container.innerHTML).toContain('Failed')
  })

  // Regression: the pill used to color through dead container-only tokens
  // that exist in no theme, so it rendered colorless. Every kind must now
  // color through `cm.badge({ variant })`, and nothing outside the ClassMap
  // may appear at all (the `ownClasses` sweep covers the dead tokens).
  it.each([
    ['success', 'cm-badge-success'],
    ['warning', 'cm-badge-warning'],
    ['error', 'cm-badge-error'],
    ['info', 'cm-badge-info'],
    ['neutral', 'cm-badge-secondary'],
  ] as const)('colors the %s uppercase-pill through cm.badge({ variant })', (kind, colorToken) => {
    const container = mount(() => (
      <StatusBadge kind={kind} appearance="uppercase-pill">
        X
      </StatusBadge>
    ))
    expect(container.innerHTML).toContain(colorToken)
    expect(ownClasses(container.innerHTML)).toEqual([])
  })

  it('renders the leading icon', () => {
    const container = mount(() => <StatusBadge icon={<i data-icon="" />}>X</StatusBadge>)
    expect(container.innerHTML).toContain('data-icon=""')
  })

  it('forwards className in both appearances', () => {
    expect(mount(() => <StatusBadge className="sb-cls">X</StatusBadge>).innerHTML).toContain(
      'sb-cls',
    )
    expect(
      mount(() => (
        <StatusBadge appearance="uppercase-pill" className="sb-cls">
          X
        </StatusBadge>
      )).innerHTML,
    ).toContain('sb-cls')
  })
})

describe('StatusPill', () => {
  it('renders its children', () => {
    const container = mount(() => <StatusPill>Pending</StatusPill>)
    expect(container.innerHTML).toContain('Pending')
  })

  it('renders the leading dot by default and omits it when dot={false}', () => {
    const withDot = mount(() => <StatusPill kind="success">X</StatusPill>)
    expect(withDot.innerHTML).toContain('aria-hidden')
    const without = mount(() => <StatusPill dot={false}>X</StatusPill>)
    expect(without.innerHTML).not.toContain('aria-hidden')
  })

  it('forwards className', () => {
    const container = mount(() => <StatusPill className="sp-cls">X</StatusPill>)
    expect(container.innerHTML).toContain('sp-cls')
  })
})
