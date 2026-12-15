// @vitest-environment jsdom
/**
 * Unit tests for the Solid `FlashcardCard` — a port of
 * `@molecule/app-flashcard-card-react/src/__tests__/flashcard-card.test.tsx`:
 * the same behavioral assertions, rendered with Solid in jsdom and asserted on
 * the markup the component produces.
 *
 * @module
 */

import type { JSX } from 'solid-js'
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

vi.mock('@molecule/app-solid', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useTranslation: () => ({
    t: (_key: string, _values: unknown, opts?: { defaultValue?: string }) =>
      opts?.defaultValue ?? _key,
  }),
}))

vi.mock('@molecule/app-ui-solid', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  Button: (props: { children?: JSX.Element }) => <button data-button="">{props.children}</button>,
  Card: (props: { children?: JSX.Element; className?: string }) => (
    <div data-card="" class={props.className}>
      {props.children}
    </div>
  ),
}))

const { FlashcardCard, FlashcardCardActions, FlashcardCardBody, FlashcardCardProgress } =
  await import('../FlashcardCard.jsx')

const disposers: Array<() => void> = []

afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose()
  document.body.innerHTML = ''
})

/**
 * Renders a view with Solid's browser renderer and returns the wrapper element.
 *
 * @param view - The view to render.
 * @returns The wrapper element.
 */
function mount(view: () => JSX.Element): HTMLElement {
  const container = document.createElement('div')
  document.body.appendChild(container)
  disposers.push(render(view, container))
  return container
}

describe('FlashcardCard', () => {
  it('shows the front and a "Show answer" button before reveal', () => {
    const markup = mount(() => <FlashcardCard front="Q: 2+2?" back="A: 4" />).innerHTML
    expect(markup).toContain('Q: 2+2?')
    expect(markup).toContain('Show answer')
    expect(markup).not.toContain('A: 4')
  })

  it('shows the back and the grade buttons when defaultRevealed is set', () => {
    const markup = mount(() => (
      <FlashcardCard front="Q" back="A: 4" defaultRevealed={true} />
    )).innerHTML
    expect(markup).toContain('A: 4')
    expect(markup).toContain('Again')
    expect(markup).toContain('Hard')
    expect(markup).toContain('Good')
    expect(markup).toContain('Easy')
  })

  it('renders the progress slot', () => {
    const markup = mount(() => (
      <FlashcardCard front="Q" back="A" progress={<span data-progress="" />} />
    )).innerHTML
    expect(markup).toContain('data-progress=""')
  })

  it('forwards className onto the Card', () => {
    const markup = mount(() => <FlashcardCard front="Q" back="A" className="fc-cls" />).innerHTML
    expect(markup).toContain('fc-cls')
  })

  it('renders custom children without legacy front/back props', () => {
    const markup = mount(() => (
      <FlashcardCard className="custom-card">
        <span data-custom="">Custom body</span>
      </FlashcardCard>
    )).innerHTML
    expect(markup).toContain('custom-card')
    expect(markup).toContain('Custom body')
    expect(markup).not.toContain('Show answer')
  })

  it('renders children alongside legacy front/back content', () => {
    const markup = mount(() => (
      <FlashcardCard front="Q" back="A">
        <span data-extra="">Hint text</span>
      </FlashcardCard>
    )).innerHTML
    expect(markup).toContain('Q')
    expect(markup).toContain('Show answer')
    expect(markup).toContain('Hint text')
  })

  it('renders compound sub-components with children and className', () => {
    const markup = mount(() => (
      <FlashcardCard className="root-cls">
        <FlashcardCardProgress className="prog-cls" dataMolId="fc-prog">
          1/10
        </FlashcardCardProgress>
        <FlashcardCardBody className="body-cls" dataMolId="fc-body">
          Prompt
        </FlashcardCardBody>
        <FlashcardCardActions className="act-cls" dataMolId="fc-act">
          Grade
        </FlashcardCardActions>
      </FlashcardCard>
    )).innerHTML
    expect(markup).toContain('root-cls')
    expect(markup).toContain('prog-cls')
    expect(markup).toContain('data-mol-id="fc-prog"')
    expect(markup).toContain('1/10')
    expect(markup).toContain('body-cls')
    expect(markup).toContain('data-mol-id="fc-body"')
    expect(markup).toContain('Prompt')
    expect(markup).toContain('act-cls')
    expect(markup).toContain('data-mol-id="fc-act"')
    expect(markup).toContain('Grade')
  })
})
