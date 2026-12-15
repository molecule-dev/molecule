// @vitest-environment jsdom
/**
 * Unit tests for the Svelte `JobListingRow` — a port of
 * `@molecule/app-job-listing-row-react/src/__tests__/job-listing-row.test.tsx`:
 * the same behavioral assertions, rendered with Svelte 5 in jsdom and asserted
 * on the markup the component produces.
 *
 * @module
 */

import { createRawSnippet, flushSync, mount, type Snippet, unmount } from 'svelte'
import { afterEach, describe, expect, it, vi } from 'vitest'

// A ClassMap proxy echoing each accessed member back as its token (e.g.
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

import JobListingRow from '../JobListingRow.svelte'
import type { JobListingRowProps } from '../types.js'
import ComposedJobListingRow from './ComposedJobListingRow.svelte'

/** A snippet rendering the given markup, the way a caller fills a slot. */
const raw = (html: string): Snippet => createRawSnippet(() => ({ render: () => html }))

const instances: ReturnType<typeof mount>[] = []

afterEach(async () => {
  for (const instance of instances.splice(0)) unmount(instance)
  document.body.innerHTML = ''
})

/** Renders a {@link JobListingRow} and returns the markup it produced. */
const render = (props: JobListingRowProps): string => {
  const target = document.createElement('div')
  document.body.appendChild(target)
  instances.push(mount(JobListingRow, { target, props }))
  flushSync()
  return target.innerHTML
}

/** Renders a {@link JobListingRow} and returns its target element (for events). */
const renderHost = (props: JobListingRowProps): HTMLElement => {
  const target = document.createElement('div')
  document.body.appendChild(target)
  instances.push(mount(JobListingRow, { target, props }))
  flushSync()
  return target
}

/** The row's open button: the transparent native button over the whole row. */
const openButton = (host: HTMLElement): HTMLButtonElement =>
  host.querySelector('button[data-mol-id="job-listing-row-open"]')!

describe('JobListingRow', () => {
  it('renders children directly in the styled row without legacy fields', () => {
    const row = renderHost({
      children: 'Custom listing',
      className: 'custom-row',
    }).firstElementChild!
    expect(row.textContent?.trim()).toBe('Custom listing')
    expect(row.childElementCount).toBe(0)
    expect(row.classList.contains('custom-row')).toBe(true)
    expect(row.classList.contains('flex')).toBe(true)
  })

  it('renders legacy fields alongside children', () => {
    const row = renderHost({
      title: 'Engineer',
      company: 'Acme',
      children: 'Custom listing',
    }).firstElementChild!
    expect(row.querySelector('h3')?.textContent?.trim()).toBe('Engineer')
    expect(row.textContent?.replace(/\s+/g, '')).toBe('EngineerAcmeCustomlisting')
  })

  it('uses a composed title to name the open button and keeps actions clickable', () => {
    const open = vi.fn()
    const apply = vi.fn()
    const host = document.createElement('div')
    document.body.appendChild(host)
    instances.push(mount(ComposedJobListingRow, { target: host, props: { open, apply } }))
    flushSync()
    const title = host.querySelector('h3[data-mol-id="listing-title"]')
    const button = openButton(host)
    expect(title?.textContent?.trim()).toBe('Senior Engineer')
    expect(title?.classList.contains('custom-title')).toBe(true)
    expect(title?.classList.contains('fontWeight')).toBe(true)
    expect(
      document.getElementById(button.getAttribute('aria-labelledby') ?? '')?.contains(title),
    ).toBe(true)
    const actions = host.querySelector('[data-mol-id="listing-actions"]')
    expect(actions?.classList.contains('position')).toBe(true)
    actions?.querySelector('button')?.click()
    expect(apply).toHaveBeenCalledOnce()
    expect(open).not.toHaveBeenCalled()
    button.click()
    expect(open).toHaveBeenCalledOnce()
  })

  it('uses a default accessible name for clickable rows with arbitrary children', () => {
    const button = openButton(renderHost({ onClick: vi.fn(), children: 'Custom listing' }))
    expect(
      document.getElementById(button.getAttribute('aria-labelledby') ?? '')?.textContent,
    ).toContain('Custom listing')
  })

  it('uses ariaLabel for clickable rows with arbitrary children', () => {
    const button = openButton(
      renderHost({ onClick: vi.fn(), ariaLabel: 'Open listing', children: 'Custom listing' }),
    )
    expect(button.getAttribute('aria-label')).toBe('Open listing')
    expect(button.hasAttribute('aria-labelledby')).toBe(false)
  })

  it('renders the title inside an <h3>', () => {
    const markup = render({ title: 'Senior Engineer' })
    expect(markup).toContain('<h3')
    expect(markup).toContain('Senior Engineer')
  })

  it('renders company, location, type, salary, and postedAt when present', () => {
    const markup = render({
      title: 'T',
      company: 'Acme',
      location: 'Remote',
      type: 'Full-time',
      salary: '$120k',
      postedAt: '2d ago',
    })
    expect(markup).toContain('Acme')
    expect(markup).toContain('Remote')
    expect(markup).toContain('Full-time')
    expect(markup).toContain('$120k')
    expect(markup).toContain('2d ago')
  })

  it('renders the leading and actions slots', () => {
    const markup = render({
      title: 'T',
      leading: raw('<span data-leading=""></span>'),
      actions: raw('<span data-actions=""></span>'),
    })
    expect(markup).toContain('data-leading=""')
    expect(markup).toContain('data-actions=""')
  })

  it('renders the tags slot', () => {
    const markup = render({ title: 'T', tags: raw('<span data-tags=""></span>') })
    expect(markup).toContain('data-tags=""')
  })

  it('marks the row clickable only when onClick is supplied', () => {
    const clickable = render({ title: 'T', onClick: () => {} })
    expect(clickable).toContain('cursorPointer')
    const plain = render({ title: 'T' })
    expect(plain).not.toContain('cursorPointer')
  })

  it('without onClick there is no open button', () => {
    const clickable = render({ title: 'T', onClick: () => {} })
    expect(clickable).toContain('<button type="button"')
    expect(clickable).toContain('data-mol-id="job-listing-row-open"')
    const plain = render({ title: 'T' })
    expect(plain).not.toContain('<button')
  })

  it('clicking the open button calls onClick', () => {
    const onClick = vi.fn()
    const host = renderHost({ title: 'Senior Engineer', onClick })
    openButton(host).click()
    expect(onClick).toHaveBeenCalledTimes(1)
  })

  it('clicking an inner control does not call onClick', () => {
    const onClick = vi.fn()
    const host = renderHost({
      title: 'T',
      tags: raw('<span data-tag="">Remote</span>'),
      actions: raw('<button type="button" data-actions="">Apply</button>'),
      onClick,
    })
    host.querySelector<HTMLElement>('[data-actions]')!.click()
    host.querySelector<HTMLElement>('[data-tag]')!.click()
    expect(onClick).not.toHaveBeenCalled()
  })

  it('does not raise tags or actions wrappers when onClick is absent', () => {
    const host = renderHost({
      title: 'T',
      tags: raw('<span data-tag="">Remote</span>'),
      actions: raw('<button type="button" data-actions="">Apply</button>'),
    })
    const tag = host.querySelector<HTMLElement>('[data-tag]')
    const actions = host.querySelector<HTMLElement>('[data-actions]')
    expect(tag).not.toBeNull()
    expect(actions).not.toBeNull()
    expect(tag!.parentElement).not.toBeNull()
    expect(actions!.parentElement).not.toBeNull()
    expect(tag!.parentElement!.className).not.toContain('position')
    expect(actions!.parentElement!.className).not.toContain('position')
  })

  it('the open button is named by the label', () => {
    const host = renderHost({ title: 'Senior Frontend Engineer', onClick: () => {} })
    const labelId = openButton(host).getAttribute('aria-labelledby') ?? ''
    expect(labelId).not.toBe('')
    const heading = document.getElementById(labelId)
    expect(heading?.tagName.toLowerCase()).toBe('h3')
    expect(heading?.textContent?.trim()).toBe('Senior Frontend Engineer')
  })

  it('forwards className', () => {
    const markup = render({ title: 'T', className: 'jlr-cls' })
    expect(markup).toContain('jlr-cls')
  })
})
