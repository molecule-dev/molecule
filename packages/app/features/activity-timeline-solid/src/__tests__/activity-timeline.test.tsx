// @vitest-environment jsdom
/**
 * Unit tests for the Solid `ActivityTimeline` and `ActivityTimelineDot` — a
 * port of
 * `@molecule/app-activity-timeline-react/src/__tests__/activity-timeline.test.tsx`:
 * the same behavioral assertions, rendered with Solid in jsdom and asserted on
 * the markup the components produce.
 *
 * @module
 */

import type { JSX } from 'solid-js'
import { render } from 'solid-js/web'
import { afterEach, describe, expect, it, vi } from 'vitest'

// A Proxy ClassMap that echoes each accessed member name back as its token, so
// tests can assert *which* cm.* member a class came from (e.g. `cm-card`,
// `cm-bgBorder`, `cm-textMuted`) without naming the class of any styling library:
// the prefix keeps a member whose name is also a class (`cm-uppercase`) apart from
// it. It also records every token it handed out: a class in the markup that is not
// one of them was written by the component itself, which `ownClasses` finds.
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
        const token = `cm-${String(prop)}`
        given.add(token)
        return (..._args: unknown[]) => token
      },
    }
    return new Proxy({}, handler)
  },
}))

const { ActivityTimeline } = await import('../ActivityTimeline.jsx')
const { ActivityTimelineDot } = await import('../ActivityTimelineDot.jsx')
const { ActivityTimelineRow } = await import('../ActivityTimelineRow.jsx')

const disposers: Array<() => void> = []

afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose()
})

const events = [
  { id: '1', kind: 'call', title: 'Called Jane', description: 'Left a voicemail', meta: '2h ago' },
  { id: '2', kind: 'email', title: 'Emailed Bob' },
]

/** Concatenate every element's `class` attribute, so a sweep reads classes and never inline styles. */
function allClasses(container: HTMLElement): string {
  return Array.from(container.querySelectorAll<HTMLElement>('*'))
    .map((el) => el.getAttribute('class') ?? '')
    .join(' ')
}

/**
 * The distinct class tokens the markup carries that the ClassMap never gave, in order: with the
 * echoing ClassMap every `cm.*` call comes back as a member's name, so each of these the component
 * wrote itself.
 */
function ownClasses(container: HTMLElement): string[] {
  return Array.from(
    new Set(
      allClasses(container)
        .split(/\s+/)
        .filter((token) => token && !given.has(token)),
    ),
  )
}

/** Renders one view with Solid's browser renderer and disposes it after the test. */
function mount(view: () => JSX.Element): HTMLElement {
  const container = document.createElement('div')
  document.body.appendChild(container)
  disposers.push(render(view, container))
  return container
}

describe('ActivityTimeline (theme-aware surface)', () => {
  it('renders the panel from the cm.card() surface token', () => {
    const container = mount(() => <ActivityTimeline events={events} />)
    const cls = container.firstElementChild?.getAttribute('class') ?? ''
    expect(cls).toContain('cm-card')
  })

  it('draws the connector rail from the cm.bgBorder theme token', () => {
    const container = mount(() => <ActivityTimeline events={events} />)
    const rail = container.querySelector('[aria-hidden]')
    expect(rail).not.toBeNull()
    expect(rail?.getAttribute('class')).toContain('cm-bgBorder')
  })

  it('forwards a caller className onto the panel', () => {
    const container = mount(() => <ActivityTimeline events={events} className="tl-x" />)
    expect(container.querySelector('.tl-x')).not.toBeNull()
  })

  it('writes no class outside the ClassMap on any element', () => {
    const container = mount(() => <ActivityTimeline events={events} />)
    expect(ownClasses(container)).toEqual([])
  })

  it('renders children inside the timeline rail', () => {
    const container = mount(() => (
      <ActivityTimeline className="tl-custom">
        <div data-child-row="">Custom milestone</div>
      </ActivityTimeline>
    ))
    expect(container.querySelector('.tl-custom')).not.toBeNull()
    expect(container.querySelector('[data-child-row]')?.textContent).toBe('Custom milestone')
  })
})

describe('ActivityTimelineRow text tokens', () => {
  it('titles inherit foreground (no explicit color) and meta/description use cm.textMuted', () => {
    const container = mount(() => <ActivityTimeline events={events} />)
    const heading = container.querySelector('h3')
    expect(heading?.getAttribute('class') ?? '').not.toContain('cm-textOnSurface')
    // meta span + description paragraph resolve to the muted theme token.
    const classes = allClasses(container)
    expect(classes).toContain('cm-textMuted')
    expect(classes).toContain('cm-uppercase')
  })

  it('renders children and merges className onto the row', () => {
    const container = mount(() => (
      <ActivityTimelineRow className="row-custom">
        <span data-row-child="">Extra detail</span>
      </ActivityTimelineRow>
    ))
    expect(container.firstElementChild?.getAttribute('class')).toContain('row-custom')
    expect(container.querySelector('[data-row-child]')?.textContent).toBe('Extra detail')
  })
})

describe('ActivityTimelineDot default tone', () => {
  it('defaults to theme tokens (bgPrimarySubtle + textPrimary)', () => {
    const container = mount(() => <ActivityTimelineDot tone={{ icon: 'event' }} />)
    // Whole tokens: `cm-bgPrimary` is the start of `cm-bgPrimarySubtle`.
    const tokens = (container.firstElementChild?.getAttribute('class') ?? '').split(/\s+/)
    expect(tokens).toContain('cm-bgPrimarySubtle')
    expect(tokens).toContain('cm-textPrimary')
    expect(tokens).toContain('cm-roundedFull')
    expect(tokens).toContain('cm-position') // cm.position('absolute')
    expect(tokens).not.toContain('cm-bgPrimary')
    expect(tokens).not.toContain('cm-textOnPrimary')
    expect(ownClasses(container)).toEqual([])
  })

  it('honours a consumer-supplied dotClass/iconClass override', () => {
    const container = mount(() => (
      <ActivityTimelineDot
        tone={{ icon: 'event', dotClass: 'custom-dot', iconClass: 'custom-icon' }}
      />
    ))
    const cls = container.firstElementChild?.getAttribute('class') ?? ''
    expect(cls).toContain('custom-dot')
    expect(cls).toContain('custom-icon')
    expect(cls).not.toContain('cm-bgPrimarySubtle')
  })

  it('renders children inside the dot', () => {
    const container = mount(() => (
      <ActivityTimelineDot className="dot-custom">
        <span data-dot-child="">★</span>
      </ActivityTimelineDot>
    ))
    expect(container.firstElementChild?.getAttribute('class')).toContain('dot-custom')
    expect(container.querySelector('[data-dot-child]')?.textContent).toBe('★')
  })
})
