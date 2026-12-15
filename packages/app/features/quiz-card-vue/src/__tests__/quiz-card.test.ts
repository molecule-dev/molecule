// @vitest-environment jsdom
/**
 * Unit tests for the Vue `QuizCard` — a port of
 * `@molecule/app-quiz-card-react/src/__tests__/quiz-card.test.tsx`: the same
 * behavioral assertions, rendered with Vue in jsdom and asserted on the markup
 * the component produces.
 *
 * @module
 */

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

vi.mock('@molecule/app-vue', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useTranslation: () => ({
    t: (_key: string, _values: unknown, opts?: { defaultValue?: string }) =>
      opts?.defaultValue ?? _key,
  }),
}))

vi.mock('@molecule/app-ui-vue', async (importOriginal) => {
  const { defineComponent, h } = await import('vue')
  return {
    ...(await importOriginal<Record<string, unknown>>()),
    Button: defineComponent({
      name: 'Button',
      props: { variant: String, color: String, onClick: Function, disabled: Boolean },
      setup(props, { slots }) {
        return () => h('button', { 'data-button': '', disabled: props.disabled }, slots.default?.())
      },
    }),
    Card: defineComponent({
      name: 'Card',
      props: { className: String },
      setup(props, { slots }) {
        return () => h('div', { 'data-card': '', class: props.className }, slots.default?.())
      },
    }),
  }
})

import { createApp, defineComponent, h, type VNodeChild } from 'vue'

import { QuizCard } from '../QuizCard.js'
import {
  QuizCardExplanation,
  QuizCardFooter,
  QuizCardHeader,
  QuizCardOptions,
  QuizCardProgress,
  QuizCardQuestion,
} from '../QuizCardParts.js'
import type { QuizCardProps } from '../types.js'

afterEach(() => {
  document.body.innerHTML = ''
})

/**
 * Mounts a {@link QuizCard} with the given props and returns the markup it
 * produced.
 *
 * @param props - The card's props.
 * @returns The markup.
 */
const render = (props: QuizCardProps, slots?: Record<string, () => VNodeChild[]>): string => {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const app = createApp(defineComponent({ render: () => h(QuizCard, props, slots) }))
  app.mount(host)
  const markup = host.innerHTML
  app.unmount()
  host.remove()
  return markup
}

const options = [
  { id: 'a', label: 'Paris' },
  { id: 'b', label: 'London' },
  { id: 'c', label: 'Berlin' },
]

describe('QuizCard', () => {
  it('renders the question and every option', () => {
    const markup = render({ question: 'Capital of France?', options })
    expect(markup).toContain('Capital of France?')
    expect(markup).toContain('Paris')
    expect(markup).toContain('London')
    expect(markup).toContain('Berlin')
  })

  it('renders the progress and timer slots', () => {
    const markup = render({
      question: 'Q',
      options,
      progress: '2 / 10',
      timer: h('span', { 'data-timer': '' }),
    })
    expect(markup).toContain('2 / 10')
    expect(markup).toContain('data-timer=""')
  })

  it('renders the submit button disabled until an option is selected', () => {
    const markup = render({ question: 'Q', options })
    expect(markup).toContain('Submit answer')
    expect(markup).toMatch(/<button[^>]*data-button=""[^>]*disabled/)
  })

  it('renders one option button per option', () => {
    const markup = render({ question: 'Q', options })
    // 3 option buttons + 1 submit button
    expect(markup.match(/<button/g) ?? []).toHaveLength(4)
  })

  it('does not reveal the explanation before submit', () => {
    const markup = render({
      question: 'Q',
      options,
      explanation: 'Paris is the capital.',
    })
    expect(markup).not.toContain('Paris is the capital.')
  })

  it('forwards className onto the Card', () => {
    const markup = render({ question: 'Q', options, className: 'qc-cls' })
    expect(markup).toContain('qc-cls')
  })

  it('renders children below the legacy quiz content', () => {
    const markup = render(
      { question: 'Q', options },
      { default: () => [h('div', { 'data-extra': '' }, 'Hint')] },
    )
    expect(markup).toContain('Q')
    expect(markup).toContain('data-extra=""')
    expect(markup).toContain('Hint')
  })

  it('renders custom children without legacy question or options props', () => {
    const markup = render(
      { className: 'custom-quiz' },
      { default: () => [h('div', { 'data-custom': '' }, 'Custom prompt')] },
    )
    expect(markup).toContain('custom-quiz')
    expect(markup).toContain('Custom prompt')
    expect(markup).not.toContain('<h2')
    expect(markup).not.toContain('Submit answer')
  })

  it('composes compound sub-components with className and dataMolId', () => {
    const markup = render(
      {},
      {
        default: () => [
          h(
            QuizCardHeader,
            { className: 'hdr-cls', dataMolId: 'qc-hdr' },
            {
              default: () => [
                h(
                  QuizCardProgress,
                  { className: 'prg-cls', dataMolId: 'qc-prg' },
                  { default: () => ['1 / 5'] },
                ),
              ],
            },
          ),
          h(
            QuizCardQuestion,
            { className: 'qst-cls', dataMolId: 'qc-qst' },
            { default: () => ['Question?'] },
          ),
          h(
            QuizCardOptions,
            { className: 'opt-cls', dataMolId: 'qc-opt' },
            { default: () => ['Choice A'] },
          ),
          h(
            QuizCardExplanation,
            { className: 'exp-cls', dataMolId: 'qc-exp' },
            { default: () => ['Because.'] },
          ),
          h(
            QuizCardFooter,
            { className: 'ftr-cls', dataMolId: 'qc-ftr' },
            { default: () => ['Next'] },
          ),
        ],
      },
    )
    expect(markup).toContain('hdr-cls')
    expect(markup).toContain('data-mol-id="qc-hdr"')
    expect(markup).toContain('prg-cls')
    expect(markup).toContain('data-mol-id="qc-prg"')
    expect(markup).toContain('qst-cls')
    expect(markup).toContain('data-mol-id="qc-qst"')
    expect(markup).toContain('opt-cls')
    expect(markup).toContain('data-mol-id="qc-opt"')
    expect(markup).toContain('exp-cls')
    expect(markup).toContain('data-mol-id="qc-exp"')
    expect(markup).toContain('ftr-cls')
    expect(markup).toContain('data-mol-id="qc-ftr"')
  })
})
