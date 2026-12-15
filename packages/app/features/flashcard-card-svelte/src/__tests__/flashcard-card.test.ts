// @vitest-environment jsdom
/**
 * Unit tests for `FlashcardCard`, ported from
 * `@molecule/app-flashcard-card-react`'s own suite: the same behavioral
 * assertions, rendered with a real mount (jsdom) and the bonded ClassMap.
 */
import '@molecule/app-framework-conformance/ui/setup'
import {
  type ComponentProps,
  createRawSnippet,
  flushSync,
  mount,
  type Snippet,
  unmount,
} from 'svelte'
import { describe, expect, it } from 'vitest'

import FlashcardCard from '../FlashcardCard.svelte'
import FlashcardCardActions from '../FlashcardCardActions.svelte'
import FlashcardCardBody from '../FlashcardCardBody.svelte'
import FlashcardCardProgress from '../FlashcardCardProgress.svelte'

/** A snippet rendering the given markup, the way a caller fills a slot. */
const raw = (html: string): Snippet => createRawSnippet(() => ({ render: () => html }))

/**
 * Renders a `FlashcardCard` with the given props, returning the host markup.
 *
 * @param props - The card's props.
 * @returns The markup.
 */
const render = (props: ComponentProps<typeof FlashcardCard>): string => {
  const target = document.createElement('div')
  document.body.appendChild(target)
  const instance = mount(FlashcardCard, { target, props })
  flushSync()
  const markup = target.innerHTML
  unmount(instance)
  target.remove()
  return markup
}

describe('FlashcardCard', () => {
  it('shows the front and a "Show answer" button before reveal', () => {
    const markup = render({ front: 'Q: 2+2?', back: 'A: 4' })
    expect(markup).toContain('Q: 2+2?')
    expect(markup).toContain('Show answer')
    expect(markup).not.toContain('A: 4')
  })

  it('shows the back and the grade buttons when defaultRevealed is set', () => {
    const markup = render({ front: 'Q', back: 'A: 4', defaultRevealed: true })
    expect(markup).toContain('A: 4')
    expect(markup).toContain('Again')
    expect(markup).toContain('Hard')
    expect(markup).toContain('Good')
    expect(markup).toContain('Easy')
  })

  it('renders the progress slot', () => {
    const markup = render({
      front: 'Q',
      back: 'A',
      progress: raw('<span data-progress=""></span>'),
    })
    expect(markup).toContain('data-progress=""')
  })

  it('forwards className onto the Card', () => {
    const markup = render({ front: 'Q', back: 'A', className: 'fc-cls' })
    expect(markup).toContain('fc-cls')
  })

  it('renders custom children without legacy front/back props', () => {
    const markup = render({
      className: 'custom-card',
      children: raw('<span data-custom="">Custom body</span>'),
    })
    expect(markup).toContain('custom-card')
    expect(markup).toContain('Custom body')
    expect(markup).not.toContain('Show answer')
  })

  it('renders children alongside legacy front/back content', () => {
    const markup = render({
      front: 'Q',
      back: 'A',
      children: raw('<span data-extra="">Hint text</span>'),
    })
    expect(markup).toContain('Q')
    expect(markup).toContain('Show answer')
    expect(markup).toContain('Hint text')
  })

  it('renders compound sub-components with children and className', () => {
    const renderSub = <T extends typeof FlashcardCardProgress>(
      component: T,
      props: ComponentProps<T>,
    ): string => {
      const target = document.createElement('div')
      document.body.appendChild(target)
      const instance = mount(component, { target, props })
      flushSync()
      const out = target.innerHTML
      unmount(instance)
      target.remove()
      return out
    }
    const prog = renderSub(FlashcardCardProgress, {
      className: 'prog-cls',
      dataMolId: 'fc-prog',
      children: '1/10',
    })
    const body = renderSub(FlashcardCardBody, {
      className: 'body-cls',
      dataMolId: 'fc-body',
      children: 'Prompt',
    })
    const act = renderSub(FlashcardCardActions, {
      className: 'act-cls',
      dataMolId: 'fc-act',
      children: 'Grade',
    })
    expect(prog).toContain('prog-cls')
    expect(prog).toContain('data-mol-id="fc-prog"')
    expect(prog).toContain('1/10')
    expect(body).toContain('body-cls')
    expect(body).toContain('data-mol-id="fc-body"')
    expect(body).toContain('Prompt')
    expect(act).toContain('act-cls')
    expect(act).toContain('data-mol-id="fc-act"')
    expect(act).toContain('Grade')
  })
})
