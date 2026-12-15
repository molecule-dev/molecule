// @vitest-environment jsdom
/**
 * Unit tests for the Vue `ActivityTimeline` and `ActivityTimelineDot` — a port
 * of `@molecule/app-activity-timeline-react/src/__tests__/activity-timeline.test.tsx`:
 * the same behavioral assertions, rendered with Vue in jsdom and asserted on the
 * markup the components produce.
 *
 * @module
 */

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

import { createApp, defineComponent, h } from 'vue'

const { ActivityTimeline } = await import('../ActivityTimeline.js')
const { ActivityTimelineDot } = await import('../ActivityTimelineDot.js')
const { ActivityTimelineRow } = await import('../ActivityTimelineRow.js')

afterEach(() => {
  document.body.innerHTML = ''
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

/** Mounts one component and returns the host element it rendered into. */
function render(
  component: unknown,
  props: Record<string, unknown>,
  slots?: Record<string, () => unknown[]>,
): HTMLElement {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const app = createApp(defineComponent({ render: () => h(component as never, props, slots) }))
  app.mount(host)
  return host
}

describe('ActivityTimeline (theme-aware surface)', () => {
  it('renders the panel from the cm.card() surface token', () => {
    const container = render(ActivityTimeline, { events })
    const cls = container.firstElementChild?.getAttribute('class') ?? ''
    expect(cls).toContain('cm-card')
  })

  it('draws the connector rail from the cm.bgBorder theme token', () => {
    const container = render(ActivityTimeline, { events })
    const rail = container.querySelector('[aria-hidden]')
    expect(rail).not.toBeNull()
    expect(rail?.getAttribute('class')).toContain('cm-bgBorder')
  })

  it('forwards a caller className onto the panel', () => {
    const container = render(ActivityTimeline, { events, className: 'tl-x' })
    expect(container.querySelector('.tl-x')).not.toBeNull()
  })

  it('writes no class outside the ClassMap on any element', () => {
    const container = render(ActivityTimeline, { events })
    expect(ownClasses(container)).toEqual([])
  })

  it('renders children inside the timeline rail', () => {
    const container = render(
      ActivityTimeline,
      { className: 'tl-custom' },
      { default: () => [h('div', { 'data-child-row': '' }, 'Custom milestone')] },
    )
    expect(container.querySelector('.tl-custom')).not.toBeNull()
    expect(container.querySelector('[data-child-row]')?.textContent).toBe('Custom milestone')
  })
})

describe('ActivityTimelineRow text tokens', () => {
  it('titles inherit foreground (no explicit color) and meta/description use cm.textMuted', () => {
    const container = render(ActivityTimeline, { events })
    const heading = container.querySelector('h3')
    expect(heading?.getAttribute('class') ?? '').not.toContain('cm-textOnSurface')
    // meta span + description paragraph resolve to the muted theme token.
    const classes = allClasses(container)
    expect(classes).toContain('cm-textMuted')
    expect(classes).toContain('cm-uppercase')
  })

  it('renders children and merges className onto the row', () => {
    const container = render(
      ActivityTimelineRow,
      { className: 'row-custom' },
      { default: () => [h('span', { 'data-row-child': '' }, 'Extra detail')] },
    )
    expect(container.firstElementChild?.getAttribute('class')).toContain('row-custom')
    expect(container.querySelector('[data-row-child]')?.textContent).toBe('Extra detail')
  })
})

describe('ActivityTimelineDot default tone', () => {
  it('defaults to theme tokens (bgPrimarySubtle + textPrimary)', () => {
    const container = render(ActivityTimelineDot, { tone: { icon: 'event' } })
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
    const container = render(ActivityTimelineDot, {
      tone: { icon: 'event', dotClass: 'custom-dot', iconClass: 'custom-icon' },
    })
    const cls = container.firstElementChild?.getAttribute('class') ?? ''
    expect(cls).toContain('custom-dot')
    expect(cls).toContain('custom-icon')
    expect(cls).not.toContain('cm-bgPrimarySubtle')
  })

  it('renders children inside the dot', () => {
    const container = render(
      ActivityTimelineDot,
      { className: 'dot-custom' },
      { default: () => [h('span', { 'data-dot-child': '' }, '★')] },
    )
    expect(container.firstElementChild?.getAttribute('class')).toContain('dot-custom')
    expect(container.querySelector('[data-dot-child]')?.textContent).toBe('★')
  })
})
