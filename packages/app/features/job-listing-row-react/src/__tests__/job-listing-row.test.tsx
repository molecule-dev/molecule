// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { JobListingRowProps } from '../JobListingRow.js'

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
  await import('../JobListingRow.js')

const html = (el: Parameters<typeof renderToStaticMarkup>[0]): string => renderToStaticMarkup(el)

/** Mounted roots, unmounted after each test. */
const mounted: Array<() => void> = []

afterEach(() => {
  for (const unmount of mounted.splice(0)) unmount()
})

/**
 * Mounts the component into the document (the string renderer cannot fire
 * events) and returns its host element.
 */
const mount = (props: JobListingRowProps): HTMLElement => {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  act(() => {
    root.render(createElement(JobListingRow, props))
  })
  mounted.push(() => {
    act(() => {
      root.unmount()
    })
    host.remove()
  })
  return host
}

/** The row's open button: the transparent native button over the whole row. */
const openButton = (host: HTMLElement): HTMLButtonElement =>
  host.querySelector('button[data-mol-id="job-listing-row-open"]')!

describe('JobListingRow', () => {
  it('renders children directly in the styled row without legacy fields', () => {
    const row = mount({ children: 'Custom listing', className: 'custom-row' }).firstElementChild!
    expect(row.textContent).toBe('Custom listing')
    expect(row.childElementCount).toBe(0)
    expect(row.classList.contains('custom-row')).toBe(true)
    expect(row.classList.contains('flex')).toBe(true)
  })

  it('renders legacy fields alongside children', () => {
    const row = mount({
      title: 'Engineer',
      company: 'Acme',
      children: 'Custom listing',
    }).firstElementChild!
    expect(row.querySelector('h3')?.textContent).toBe('Engineer')
    expect(row.textContent).toBe('EngineerAcmeCustom listing')
    expect(row.lastChild?.textContent).toBe('Custom listing')
  })

  it('uses a composed title to name the open button and keeps actions clickable', () => {
    const open = vi.fn()
    const apply = vi.fn()
    const host = mount({
      onClick: open,
      children: [
        createElement(
          JobListingRowBody,
          { key: 'body' },
          createElement(
            JobListingRowTitle,
            { className: 'custom-title', dataMolId: 'listing-title' },
            'Senior Engineer',
          ),
        ),
        createElement(
          JobListingRowActions,
          { key: 'actions', dataMolId: 'listing-actions' },
          createElement('button', { type: 'button', onClick: apply }, 'Apply'),
        ),
      ],
    })
    const title = host.querySelector('h3[data-mol-id="listing-title"]')
    const button = openButton(host)
    expect(title?.textContent).toBe('Senior Engineer')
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
    const button = openButton(mount({ onClick: vi.fn(), children: 'Custom listing' }))
    expect(
      document.getElementById(button.getAttribute('aria-labelledby') ?? '')?.textContent,
    ).toContain('Custom listing')
  })

  it('uses ariaLabel for clickable rows with arbitrary children', () => {
    const button = openButton(
      mount({ onClick: vi.fn(), ariaLabel: 'Open listing', children: 'Custom listing' }),
    )
    expect(button.getAttribute('aria-label')).toBe('Open listing')
    expect(button.hasAttribute('aria-labelledby')).toBe(false)
  })

  it('renders the title inside an <h3>', () => {
    const markup = html(createElement(JobListingRow, { title: 'Senior Engineer' }))
    expect(markup).toContain('<h3')
    expect(markup).toContain('Senior Engineer')
  })

  it('renders company, location, type, salary, and postedAt when present', () => {
    const markup = html(
      createElement(JobListingRow, {
        title: 'T',
        company: 'Acme',
        location: 'Remote',
        type: 'Full-time',
        salary: '$120k',
        postedAt: '2d ago',
      }),
    )
    expect(markup).toContain('Acme')
    expect(markup).toContain('Remote')
    expect(markup).toContain('Full-time')
    expect(markup).toContain('$120k')
    expect(markup).toContain('2d ago')
  })

  it('renders the leading and actions slots', () => {
    const markup = html(
      createElement(JobListingRow, {
        title: 'T',
        leading: createElement('span', { 'data-leading': '' }),
        actions: createElement('span', { 'data-actions': '' }),
      }),
    )
    expect(markup).toContain('data-leading=""')
    expect(markup).toContain('data-actions=""')
  })

  it('renders the tags slot', () => {
    const markup = html(
      createElement(JobListingRow, {
        title: 'T',
        tags: createElement('span', { 'data-tags': '' }),
      }),
    )
    expect(markup).toContain('data-tags=""')
  })

  it('marks the row clickable only when onClick is supplied', () => {
    const clickable = html(createElement(JobListingRow, { title: 'T', onClick: () => {} }))
    expect(clickable).toContain('cursorPointer')
    const plain = html(createElement(JobListingRow, { title: 'T' }))
    expect(plain).not.toContain('cursorPointer')
  })

  it('without onClick there is no open button', () => {
    const clickable = html(createElement(JobListingRow, { title: 'T', onClick: () => {} }))
    expect(clickable).toContain('<button type="button"')
    expect(clickable).toContain('data-mol-id="job-listing-row-open"')
    const plain = html(createElement(JobListingRow, { title: 'T' }))
    expect(plain).not.toContain('<button')
  })

  it('clicking the open button calls onClick', () => {
    const onClick = vi.fn()
    const host = mount({ title: 'Senior Engineer', onClick })
    openButton(host).click()
    expect(onClick).toHaveBeenCalledTimes(1)
  })

  it('clicking an inner control does not call onClick', () => {
    const onClick = vi.fn()
    const host = mount({
      title: 'T',
      tags: createElement('span', { 'data-tag': '' }, 'Remote'),
      actions: createElement('button', { type: 'button', 'data-actions': '' }, 'Apply'),
      onClick,
    })
    const actionsEl = host.querySelector<HTMLElement>('[data-actions]')!
    const tagEl = host.querySelector<HTMLElement>('[data-tag]')!
    actionsEl.click()
    tagEl.click()
    expect(onClick).not.toHaveBeenCalled()
    // Tags wrapper sizes to its chips (align-self: flex-start) so empty space
    // to the right stays clickable through the row overlay.
    expect(tagEl.parentElement?.style.alignSelf).toBe('flex-start')
    expect(tagEl.parentElement?.className).toContain('position')
    expect(actionsEl.parentElement?.className).toContain('position')
  })

  it('does not raise tags or actions wrappers when onClick is absent', () => {
    const host = mount({
      title: 'T',
      tags: createElement('span', { 'data-tag': '' }, 'Remote'),
      actions: createElement('button', { type: 'button', 'data-actions': '' }, 'Apply'),
    })
    expect(host.querySelector('[data-tag]')?.parentElement?.className).not.toContain('position')
    expect(host.querySelector('[data-actions]')?.parentElement?.className).not.toContain('position')
  })

  it('the open button is named by the label', () => {
    const host = mount({ title: 'Senior Frontend Engineer', onClick: () => {} })
    const button = openButton(host)
    const labelId = button.getAttribute('aria-labelledby') ?? ''
    expect(labelId).not.toBe('')
    const heading = document.getElementById(labelId)
    expect(heading?.tagName.toLowerCase()).toBe('h3')
    expect(heading?.textContent).toBe('Senior Frontend Engineer')
  })

  it('forwards className', () => {
    const markup = html(createElement(JobListingRow, { title: 'T', className: 'jlr-cls' }))
    expect(markup).toContain('jlr-cls')
  })
})
