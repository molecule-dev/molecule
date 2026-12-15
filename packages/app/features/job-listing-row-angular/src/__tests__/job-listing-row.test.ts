// @vitest-environment jsdom
/**
 * Unit tests of `JobListingRow` — the port of
 * `@molecule/app-job-listing-row-react/src/__tests__/job-listing-row.test.tsx`.
 * The React suite renders the component with mocked UI dependencies and
 * asserts the markup; this port mounts the same mocked tree through Angular's
 * real renderer (the same `createApplication` + JIT host approach the
 * conformance kit's Angular adapter uses) and asserts the same markup strings.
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

import { provideDomPlacement } from '@molecule/app-angular'

// Proxy ClassMap echoing each accessed member back as its token (e.g.
// `cursorPointer`), so tests can assert which cm.* class was applied without
// a real bond — the same mock the React tests use.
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

const { JobListingRow, JobListingRowActions, JobListingRowBody, JobListingRowTitle } =
  await import('../job-listing-row.component.js')

/** A mounted spec host: its DOM, a props setter, and a teardown. */
interface Mounted {
  /** The host element whose children the component template produced. */
  readonly host: HTMLElement
  /** Merges props over the current ones and flushes change detection. */
  setProps(next: Record<string, unknown>): Promise<void>
  /** Destroys the app and removes the host. */
  destroy(): Promise<void>
}

/**
 * Mounts one standalone component through a JIT host template, written
 * exactly the way an Angular app would write it.
 *
 * @param template - The host template (the component element + projected content).
 * @param component - The component classes under test.
 * @param props - The props object the template reads as `p['name']`.
 * @returns The mounted host.
 */
async function mount(
  template: string,
  component: Type<unknown> | Type<unknown>[],
  props: Record<string, unknown> = {},
): Promise<Mounted> {
  const Host = Component({
    selector: 'mol-spec-host',
    standalone: true,
    imports: Array.isArray(component) ? component : [component],
    changeDetection: ChangeDetectionStrategy.Eager,
    template,
  })(
    class SpecHost {
      /** The props the template binds. */
      p: Record<string, unknown> = props
    },
  )
  const appRef: ApplicationRef = await createApplication({
    providers: [provideZonelessChangeDetection(), provideDomPlacement()],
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
    setProps: async (next: Record<string, unknown>) => {
      ref.instance.p = { ...ref.instance.p, ...next }
      ref.changeDetectorRef.markForCheck()
      appRef.tick()
    },
    destroy: async () => {
      appRef.destroy()
      host.remove()
    },
  }
}

const mounted: Mounted[] = []

const render = async (props: Record<string, unknown> = {}): Promise<Mounted> => {
  const m = await mount(
    `<div mol-job-listing-row [title]="p['title']" [company]="p['company']" [location]="p['location']" [type]="p['type']" [salary]="p['salary']" [postedAt]="p['postedAt']" [onClick]="p['onClick']" [className]="p['className']"></div>`,
    JobListingRow as Type<unknown>,
    props,
  )
  mounted.push(m)
  return m
}

/** The row's open button: the transparent native button over the whole row. */
const openButton = (host: HTMLElement): HTMLButtonElement =>
  host.querySelector('button[data-mol-id="job-listing-row-open"]')!

afterEach(async () => {
  for (const m of mounted.splice(0)) await m.destroy()
})

describe('JobListingRow', () => {
  it('renders children directly in the styled row without legacy fields', async () => {
    const m = await mount(
      '<div mol-job-listing-row className="custom-row">Custom listing</div>',
      JobListingRow,
    )
    mounted.push(m)
    const row = m.host.firstElementChild!
    expect(row.textContent).toBe('Custom listing')
    expect(row.childElementCount).toBe(0)
    expect(row.classList.contains('custom-row')).toBe(true)
    expect(row.classList.contains('flex')).toBe(true)
  })

  it('renders legacy fields alongside children', async () => {
    const m = await mount(
      '<div mol-job-listing-row company="Acme"><strong slot="title">Engineer</strong>Custom listing</div>',
      JobListingRow,
    )
    mounted.push(m)
    const row = m.host.firstElementChild!
    expect(row.querySelector('h3')?.textContent?.trim()).toBe('Engineer')
    expect(row.textContent?.replace(/\s+/g, '')).toBe('EngineerAcmeCustomlisting')
  })

  it('uses a composed title to name the open button and keeps actions clickable', async () => {
    const open = vi.fn()
    const apply = vi.fn()
    const m = await mount(
      `<div mol-job-listing-row [onClick]="p['open']">
        <div mol-job-listing-row-body>
          <h3 mol-job-listing-row-title className="custom-title" dataMolId="listing-title">Senior Engineer</h3>
        </div>
        <div mol-job-listing-row-actions dataMolId="listing-actions">
          <button type="button" (click)="p['apply']()">Apply</button>
        </div>
      </div>`,
      [JobListingRow, JobListingRowBody, JobListingRowTitle, JobListingRowActions],
      { apply },
    )
    mounted.push(m)
    const title = m.host.querySelector('h3[data-mol-id="listing-title"]')
    const actions = m.host.querySelector('[data-mol-id="listing-actions"]')
    expect(openButton(m.host)).toBeNull()
    expect(actions?.classList.contains('position')).toBe(false)
    await m.setProps({ open })
    const button = openButton(m.host)
    expect(title?.textContent?.trim()).toBe('Senior Engineer')
    expect(title?.classList.contains('custom-title')).toBe(true)
    expect(title?.classList.contains('fontWeight')).toBe(true)
    expect(
      document.getElementById(button.getAttribute('aria-labelledby') ?? '')?.contains(title),
    ).toBe(true)
    expect(actions?.classList.contains('position')).toBe(true)
    actions?.querySelector('button')?.click()
    expect(apply).toHaveBeenCalledOnce()
    expect(open).not.toHaveBeenCalled()
    button.click()
    expect(open).toHaveBeenCalledOnce()
    await m.setProps({ open: undefined })
    expect(openButton(m.host)).toBeNull()
    expect(actions?.classList.contains('position')).toBe(false)
  })

  it('uses a default accessible name for clickable rows with arbitrary children', async () => {
    const m = await mount(
      `<div mol-job-listing-row [onClick]="p['open']">Custom listing</div>`,
      JobListingRow,
      { open: vi.fn() },
    )
    mounted.push(m)
    const button = openButton(m.host)
    expect(
      document.getElementById(button.getAttribute('aria-labelledby') ?? '')?.textContent,
    ).toContain('Custom listing')
  })

  it('uses ariaLabel for clickable rows with arbitrary children', async () => {
    const m = await mount(
      '<div mol-job-listing-row [onClick]="p[\'open\']" ariaLabel="Open listing">Custom listing</div>',
      JobListingRow,
      { open: vi.fn() },
    )
    mounted.push(m)
    const button = openButton(m.host)
    expect(button.getAttribute('aria-label')).toBe('Open listing')
    expect(button.hasAttribute('aria-labelledby')).toBe(false)
  })

  it('renders the title inside an <h3>', async () => {
    const m = await render({ title: 'Senior Engineer' })
    expect(m.host.innerHTML).toContain('<h3')
    expect(m.host.innerHTML).toContain('Senior Engineer')
  })

  it('renders company, location, type, salary, and postedAt when present', async () => {
    const m = await render({
      title: 'T',
      company: 'Acme',
      location: 'Remote',
      type: 'Full-time',
      salary: '$120k',
      postedAt: '2d ago',
    })
    expect(m.host.innerHTML).toContain('Acme')
    expect(m.host.innerHTML).toContain('Remote')
    expect(m.host.innerHTML).toContain('Full-time')
    expect(m.host.innerHTML).toContain('$120k')
    expect(m.host.innerHTML).toContain('2d ago')
  })

  it('renders the leading and actions slots', async () => {
    const m = await mount(
      `<div mol-job-listing-row [title]="p['title']"><span slot="leading" data-leading>AC</span><span slot="actions" data-actions></span></div>`,
      JobListingRow as Type<unknown>,
      { title: 'T' },
    )
    mounted.push(m)
    expect(m.host.innerHTML).toContain('data-leading=""')
    expect(m.host.innerHTML).toContain('data-actions=""')
  })

  it('renders the tags slot', async () => {
    const m = await mount(
      `<div mol-job-listing-row [title]="p['title']"><span slot="tags" data-tags></span></div>`,
      JobListingRow as Type<unknown>,
      { title: 'T' },
    )
    mounted.push(m)
    expect(m.host.innerHTML).toContain('data-tags=""')
  })

  it('marks the row clickable only when onClick is supplied', async () => {
    const clickable = await render({ title: 'T', onClick: () => {} })
    expect(clickable.host.innerHTML).toContain('cursorPointer')
    const plain = await render({ title: 'T' })
    expect(plain.host.innerHTML).not.toContain('cursorPointer')
  })

  it('without onClick there is no open button', async () => {
    const clickable = await render({ title: 'T', onClick: () => {} })
    expect(clickable.host.innerHTML).toContain('<button type="button"')
    expect(clickable.host.innerHTML).toContain('data-mol-id="job-listing-row-open"')
    const plain = await render({ title: 'T' })
    expect(plain.host.innerHTML).not.toContain('<button')
  })

  it('clicking the open button calls onClick', async () => {
    const onClick = vi.fn()
    const m = await render({ title: 'Senior Engineer', onClick })
    openButton(m.host).click()
    expect(onClick).toHaveBeenCalledTimes(1)
  })

  it('clicking an inner control does not call onClick', async () => {
    const onClick = vi.fn()
    const m = await mount(
      `<div mol-job-listing-row [title]="p['title']" [onClick]="p['onClick']"><span slot="tags" data-tag>Remote</span><button type="button" slot="actions" data-actions>Apply</button></div>`,
      JobListingRow as Type<unknown>,
      { title: 'T', onClick },
    )
    mounted.push(m)
    m.host.querySelector<HTMLElement>('[data-actions]')!.click()
    m.host.querySelector<HTMLElement>('[data-tag]')!.click()
    expect(onClick).not.toHaveBeenCalled()
  })

  it('does not raise tags or actions wrappers when onClick is absent', async () => {
    const m = await mount(
      `<div mol-job-listing-row [title]="p['title']"><span slot="tags" data-tag>Remote</span><button type="button" slot="actions" data-actions>Apply</button></div>`,
      JobListingRow as Type<unknown>,
      { title: 'T' },
    )
    mounted.push(m)
    const tag = m.host.querySelector<HTMLElement>('[data-tag]')
    const actions = m.host.querySelector<HTMLElement>('[data-actions]')
    expect(tag).not.toBeNull()
    expect(actions).not.toBeNull()
    expect(tag!.parentElement).not.toBeNull()
    expect(actions!.parentElement).not.toBeNull()
    expect(tag!.parentElement!.className).not.toContain('position')
    expect(actions!.parentElement!.className).not.toContain('position')
  })

  it('the open button is named by the label', async () => {
    const m = await render({ title: 'Senior Frontend Engineer', onClick: () => {} })
    const labelId = openButton(m.host).getAttribute('aria-labelledby') ?? ''
    expect(labelId).not.toBe('')
    const heading = document.getElementById(labelId)
    expect(heading?.tagName.toLowerCase()).toBe('h3')
    expect(heading?.textContent?.trim()).toBe('Senior Frontend Engineer')
  })

  it('forwards className', async () => {
    const m = await render({ title: 'T', className: 'jlr-cls' })
    expect(m.host.querySelector('div[mol-job-listing-row]')?.getAttribute('class')).toContain(
      'jlr-cls',
    )
  })

  it('keeps a consumer list in order when an item is inserted in the middle of tags', async () => {
    const m = await mount(
      `<div mol-job-listing-row [title]="p['title']"><ng-container ngProjectAs="[slot=tags]">@for (x of p['xs']; track x) {<b>{{ x }}</b>}</ng-container></div>`,
      JobListingRow as Type<unknown>,
      { title: 'T', xs: ['a', 'c'] },
    )
    mounted.push(m)
    const labels = (): (string | null)[] =>
      Array.from(m.host.querySelectorAll('b')).map((el) => el.textContent)
    expect(labels()).toEqual(['a', 'c'])
    await m.setProps({ xs: ['a', 'b', 'c'] })
    expect(labels()).toEqual(['a', 'b', 'c'])
    await m.setProps({ xs: ['a', 'c'] })
    expect(labels()).toEqual(['a', 'c'])
  })

  it('shows and removes the company wrapper in the pass where the consumer @if adds and removes its content', async () => {
    const m = await mount(
      `<div mol-job-listing-row [title]="p['title']">@if (p['on']) {<b slot="company" data-company>Acme</b>}</div>`,
      JobListingRow as Type<unknown>,
      { title: 'T', on: false },
    )
    mounted.push(m)
    // React: `{company && <span>{company}</span>}` — no wrapper for an empty slot.
    expect(m.host.querySelector('[data-company]')).toBeNull()
    await m.setProps({ on: true })
    const projected = m.host.querySelector('[data-company]')
    expect(projected?.parentElement?.tagName.toLowerCase()).toBe('span')
    expect(projected?.textContent).toBe('Acme')
    await m.setProps({ on: false })
    expect(m.host.querySelector('[data-company]')).toBeNull()
  })
})
