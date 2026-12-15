// @vitest-environment jsdom
/**
 * Unit tests of the Angular `ActivityTimeline` and `ActivityTimelineDot` — the
 * port of
 * `@molecule/app-activity-timeline-react`'s own suite. The React suite renders
 * the components with mocked UI dependencies and asserts the markup; this port
 * mounts the same mocked tree through Angular's real renderer (the same
 * `createApplication` + JIT host approach the conformance kit's Angular adapter
 * uses) and asserts the same markup strings.
 *
 * @module
 */

import '@angular/compiler'
import {
  type ApplicationRef,
  ChangeDetectionStrategy,
  Component,
  type ComponentRef,
  createComponent,
  provideZonelessChangeDetection,
  type Type,
} from '@angular/core'
import { createApplication } from '@angular/platform-browser'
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

const { ActivityTimeline } = await import('../activity-timeline.component.js')
const { ActivityTimelineDot } = await import('../activity-timeline-dot.component.js')
const { ActivityTimelineRow } = await import('../activity-timeline-row.component.js')

/** A mounted spec host: its DOM and a teardown. */
interface Mounted {
  /** The host element whose children the component template produced. */
  readonly host: HTMLElement
  /** Destroys the app and removes the host. */
  destroy(): Promise<void>
}

/**
 * Mounts one standalone component through a JIT host template, written exactly
 * the way an Angular app would write it.
 *
 * @param template - The host template (the component element + projected content).
 * @param component - The component class under test.
 * @param props - The props object the template reads as `p['name']`.
 * @returns The mounted host.
 */
async function mount(
  template: string,
  component: Type<unknown>,
  props: Record<string, unknown> = {},
): Promise<Mounted> {
  const Host = Component({
    selector: 'mol-spec-host',
    standalone: true,
    imports: [component],
    changeDetection: ChangeDetectionStrategy.Eager,
    template,
  })(
    class SpecHost {
      /** The props the template binds. */
      p: Record<string, unknown> = props
    },
  )
  const appRef: ApplicationRef = await createApplication({
    providers: [provideZonelessChangeDetection()],
  })
  const ref: ComponentRef<{ p: Record<string, unknown> }> = createComponent(Host, {
    environmentInjector: appRef.injector,
  })
  const host = ref.location.nativeElement as HTMLElement
  document.body.appendChild(host)
  appRef.attachView(ref.hostView)
  appRef.tick()
  return {
    host,
    destroy: async () => {
      appRef.destroy()
      host.remove()
    },
  }
}

const mounted: Mounted[] = []

/** Mounts a timeline through the JIT host and tracks it for teardown. */
const render = async (props: Record<string, unknown> = {}): Promise<Mounted> => {
  const m = await mount(
    `<div mol-activity-timeline [events]="p['events']" [className]="p['className']"></div>`,
    ActivityTimeline as Type<unknown>,
    { events, ...props },
  )
  mounted.push(m)
  return m
}

/** Mounts a dot through the JIT host and tracks it for teardown. */
const renderDot = async (props: Record<string, unknown>): Promise<Mounted> => {
  const m = await mount(
    `<div mol-activity-timeline-dot [tone]="p['tone']" [className]="p['className']"></div>`,
    ActivityTimelineDot as Type<unknown>,
    props,
  )
  mounted.push(m)
  return m
}

afterEach(async () => {
  for (const m of mounted.splice(0)) await m.destroy()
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

describe('ActivityTimeline (theme-aware surface)', () => {
  it('renders the panel from the cm.card() surface token', async () => {
    const m = await render()
    const root = m.host.querySelector('[mol-activity-timeline]')
    const cls = root?.getAttribute('class') ?? ''
    expect(cls).toContain('cm-card')
  })

  it('draws the connector rail from the cm.bgBorder theme token', async () => {
    const m = await render()
    const rail = m.host.querySelector('[aria-hidden]')
    expect(rail).not.toBeNull()
    expect(rail?.getAttribute('class')).toContain('cm-bgBorder')
  })

  it('forwards a caller className onto the panel', async () => {
    const m = await render({ className: 'tl-x' })
    expect(m.host.querySelector('.tl-x')).not.toBeNull()
  })

  it('writes no class outside the ClassMap on any element', async () => {
    const m = await render()
    expect(ownClasses(m.host)).toEqual([])
  })

  it('renders children inside the timeline rail', async () => {
    const m = await mount(
      `<div mol-activity-timeline [className]="'tl-custom'"><div data-child-row="">Custom milestone</div></div>`,
      ActivityTimeline as Type<unknown>,
    )
    mounted.push(m)
    expect(m.host.querySelector('.tl-custom')).not.toBeNull()
    expect(m.host.querySelector('[data-child-row]')?.textContent).toBe('Custom milestone')
  })
})

describe('ActivityTimelineRow text tokens', () => {
  it('titles inherit foreground (no explicit color) and meta/description use cm.textMuted', async () => {
    const m = await render()
    const heading = m.host.querySelector('h3')
    expect(heading?.getAttribute('class') ?? '').not.toContain('cm-textOnSurface')
    // meta span + description paragraph resolve to the muted theme token.
    const classes = allClasses(m.host)
    expect(classes).toContain('cm-textMuted')
    expect(classes).toContain('cm-uppercase')
  })

  it('renders children and merges className onto the row', async () => {
    const m = await mount(
      `<div mol-activity-timeline-row [className]="'row-custom'"><span data-row-child="">Extra detail</span></div>`,
      ActivityTimelineRow as Type<unknown>,
    )
    mounted.push(m)
    const row = m.host.querySelector('[mol-activity-timeline-row]')
    expect(row?.getAttribute('class')).toContain('row-custom')
    expect(m.host.querySelector('[data-row-child]')?.textContent).toBe('Extra detail')
  })
})

describe('ActivityTimelineDot default tone', () => {
  it('defaults to theme tokens (bgPrimarySubtle + textPrimary)', async () => {
    const m = await renderDot({ tone: { icon: 'event' } })
    const dot = m.host.querySelector('[mol-activity-timeline-dot]')
    // Whole tokens: `cm-bgPrimary` is the start of `cm-bgPrimarySubtle`.
    const tokens = (dot?.getAttribute('class') ?? '').split(/\s+/)
    expect(tokens).toContain('cm-bgPrimarySubtle')
    expect(tokens).toContain('cm-textPrimary')
    expect(tokens).toContain('cm-roundedFull')
    expect(tokens).toContain('cm-position') // cm.position('absolute')
    expect(tokens).not.toContain('cm-bgPrimary')
    expect(tokens).not.toContain('cm-textOnPrimary')
    expect(ownClasses(m.host)).toEqual([])
  })

  it('honours a consumer-supplied dotClass/iconClass override', async () => {
    const m = await renderDot({
      tone: { icon: 'event', dotClass: 'custom-dot', iconClass: 'custom-icon' },
    })
    const cls = m.host.querySelector('[mol-activity-timeline-dot]')?.getAttribute('class') ?? ''
    expect(cls).toContain('custom-dot')
    expect(cls).toContain('custom-icon')
    expect(cls).not.toContain('cm-bgPrimarySubtle')
  })

  it('renders children inside the dot', async () => {
    const m = await mount(
      `<div mol-activity-timeline-dot [className]="'dot-custom'"><span data-dot-child="">★</span></div>`,
      ActivityTimelineDot as Type<unknown>,
    )
    mounted.push(m)
    const dot = m.host.querySelector('[mol-activity-timeline-dot]')
    expect(dot?.getAttribute('class')).toContain('dot-custom')
    expect(m.host.querySelector('[data-dot-child]')?.textContent).toBe('★')
  })
})
