import type { ReactNode } from 'react'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'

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

vi.mock('@molecule/app-react', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useTranslation: () => ({
    t: (_key: string, _values: unknown, opts?: { defaultValue?: string }) =>
      opts?.defaultValue ?? _key,
  }),
}))

vi.mock('@molecule/app-ui-react', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  Button: ({ children }: { children?: ReactNode }) =>
    createElement('button', { 'data-button': '' }, children),
  Modal: ({
    open,
    children,
    ...rest
  }: { open: boolean; children?: ReactNode } & Record<string, unknown>) =>
    open
      ? createElement(
          'div',
          {
            'data-modal': '',
            // The real `Modal` forwards its `data-*`/`aria-*` rest props onto
            // the dialog element; the stub mirrors that contract.
            ...Object.fromEntries(
              Object.entries(rest).filter(([k]) => k.startsWith('aria-') || k.startsWith('data-')),
            ),
          },
          children,
        )
      : null,
}))

const { OnboardingModal } = await import('../OnboardingModal.js')

const html = (el: Parameters<typeof renderToStaticMarkup>[0]): string => renderToStaticMarkup(el)

const steps = [
  { id: 's1', title: 'Welcome', body: 'Step one body' },
  { id: 's2', title: 'Connect', body: 'Step two body' },
  { id: 's3', title: 'Done', body: 'Step three body' },
]

describe('OnboardingModal', () => {
  it('renders nothing when steps is empty', () => {
    expect(html(createElement(OnboardingModal, { open: true, onClose: () => {}, steps: [] }))).toBe(
      '',
    )
  })

  it('renders the first step by default', () => {
    const markup = html(createElement(OnboardingModal, { open: true, onClose: () => {}, steps }))
    expect(markup).toContain('Welcome')
    expect(markup).toContain('Step one body')
    expect(markup).not.toContain('Step two body')
  })

  it('renders the step indicated by defaultStep', () => {
    const markup = html(
      createElement(OnboardingModal, { open: true, onClose: () => {}, steps, defaultStep: 1 }),
    )
    expect(markup).toContain('Connect')
  })

  it('shows Skip + Next on a non-last step', () => {
    const markup = html(createElement(OnboardingModal, { open: true, onClose: () => {}, steps }))
    expect(markup).toContain('Skip')
    expect(markup).toContain('Next')
    expect(markup).not.toContain('Get started')
  })

  it('shows the Back button only past the first step', () => {
    const first = html(createElement(OnboardingModal, { open: true, onClose: () => {}, steps }))
    expect(first).not.toContain('Back')
    const second = html(
      createElement(OnboardingModal, { open: true, onClose: () => {}, steps, defaultStep: 1 }),
    )
    expect(second).toContain('Back')
  })

  it('shows the "Get started" CTA on the last step and no Skip', () => {
    const markup = html(
      createElement(OnboardingModal, { open: true, onClose: () => {}, steps, defaultStep: 2 }),
    )
    expect(markup).toContain('Get started')
    expect(markup).not.toContain('Skip')
  })

  it('renders the step media slot when present', () => {
    const markup = html(
      createElement(OnboardingModal, {
        open: true,
        onClose: () => {},
        steps: [
          { id: 's1', title: 'T', body: 'B', media: createElement('img', { 'data-media': '' }) },
        ],
      }),
    )
    expect(markup).toContain('data-media=""')
  })

  it('renders nothing visible when the modal is closed', () => {
    expect(html(createElement(OnboardingModal, { open: false, onClose: () => {}, steps }))).toBe('')
  })

  it('the dialog is named by the current step title', () => {
    const markup = html(createElement(OnboardingModal, { open: true, onClose: () => {}, steps }))
    const label = markup.match(/aria-labelledby="([^"]*)"/)?.[1]
    expect(label).toBeTruthy()
    const heading = markup.match(new RegExp(`<h2[^>]*id="${label}"[^>]*>([\\s\\S]*?)</h2>`))
    expect(heading).toBeTruthy()
    expect(heading?.[1]).toContain('Welcome')

    // The name follows the step: on the second step the labelled heading
    // carries that step's title.
    const second = html(
      createElement(OnboardingModal, { open: true, onClose: () => {}, steps, defaultStep: 1 }),
    )
    const secondLabel = second.match(/aria-labelledby="([^"]*)"/)?.[1]
    const secondHeading = second.match(
      new RegExp(`<h2[^>]*id="${secondLabel}"[^>]*>([\\s\\S]*?)</h2>`),
    )
    expect(secondHeading?.[1]).toContain('Connect')
  })

  it('renders children and merges className onto the modal content', () => {
    const markup = html(
      createElement(
        OnboardingModal,
        { open: true, onClose: () => {}, steps, className: 'custom-onboarding' },
        createElement('p', { 'data-extra': 'tip' }, 'Tip text'),
      ),
    )
    expect(markup).toContain('custom-onboarding')
    expect(markup).toContain('data-extra="tip"')
    expect(markup).toContain('Tip text')
  })
})
