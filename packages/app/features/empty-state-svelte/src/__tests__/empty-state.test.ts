// @vitest-environment jsdom
/**
 * Unit tests for the Svelte `EmptyState` and `CtaCard` — a port of
 * `@molecule/app-empty-state-react/src/__tests__/empty-state.test.tsx`: the
 * same behavioral assertions, rendered with a real Svelte mount (jsdom) and the
 * bonded ClassMap. Node props are snippets, or plain strings.
 *
 * @module
 */

import '@molecule/app-framework-conformance/ui/setup'
import { createRawSnippet, flushSync, mount, type Snippet, unmount } from 'svelte'
import { afterEach, describe, expect, it } from 'vitest'

import { getClassMap } from '@molecule/app-ui'

import {
  CtaCard,
  CtaCardActions,
  CtaCardBody,
  CtaCardDescription,
  CtaCardEyebrow,
  CtaCardMedia,
  CtaCardTitle,
  EmptyState,
  EmptyStateActions,
  EmptyStateDescription,
  EmptyStateIcon,
  EmptyStateTitle,
} from '../components.js'
import type { EmptyStateComponentProps } from '../props.js'
import type { CtaCardProps } from '../types.js'

/** A snippet rendering the given markup, the way a caller fills a slot. */
const raw = (html: string): Snippet => createRawSnippet(() => ({ render: () => html }))

/**
 * Flushes the render, reads the document markup, then unmounts.
 *
 * @param instance - The mounted component instance.
 * @returns The markup the component produced.
 */
function takeMarkup(instance: ReturnType<typeof mount>): string {
  flushSync()
  const markup = document.body.innerHTML
  unmount(instance)
  document.body.innerHTML = ''
  return markup
}

/**
 * Mounts an `EmptyState` — a general collection or one selected view — and
 * returns the markup it produced.
 *
 * @param props - The empty-state props.
 * @returns The markup the component produced.
 */
const renderEmptyState = (props: EmptyStateComponentProps): string =>
  takeMarkup(mount(EmptyState, { target: document.body, props }))

/**
 * Mounts a `CtaCard` and returns the markup it produced.
 *
 * @param props - The CTA-card props.
 * @returns The markup the component produced.
 */
const renderCtaCard = (props: CtaCardProps): string =>
  takeMarkup(mount(CtaCard, { target: document.body, props }))

afterEach(() => {
  document.body.innerHTML = ''
})

describe('EmptyState', () => {
  it('renders the title inside an <h3>', () => {
    const markup = renderEmptyState({ title: 'No comments yet' })
    expect(markup).toContain('<h3')
    expect(markup).toContain('No comments yet')
  })

  it('renders the icon badge when an icon is given and omits it otherwise', () => {
    const withIcon = renderEmptyState({ title: 'T', icon: raw('<i data-icon></i>') })
    expect(withIcon).toContain('data-icon')
    const without = renderEmptyState({ title: 'T' })
    expect(without).not.toContain('data-icon')
  })

  it('renders the description when present and omits it otherwise', () => {
    expect(renderEmptyState({ title: 'T', description: 'desc-x' })).toContain('desc-x')
    expect(renderEmptyState({ title: 'T' })).not.toContain('<p')
  })

  it('renders the action node', () => {
    const markup = renderEmptyState({ title: 'T', action: raw('<button data-act></button>') })
    expect(markup).toContain('data-act')
  })

  it('sets data-mol-id and forwards className + iconWrapperClassName', () => {
    const markup = renderEmptyState({
      title: 'T',
      icon: raw('<i></i>'),
      dataMolId: 'empty-x',
      className: 'es-cls',
      iconWrapperClassName: 'icon-cls',
    })
    expect(markup).toContain('data-mol-id="empty-x"')
    expect(markup).toContain('es-cls')
    expect(markup).toContain('icon-cls')
  })

  it('applies compact spacing and typography for size="sm"', () => {
    const cm = getClassMap()
    const markup = renderEmptyState({
      title: 'Small empty',
      description: 'No items here',
      icon: raw('<i data-icon></i>'),
      action: raw('<button>Add</button>'),
      size: 'sm',
    })
    expect(markup).toContain(cm.sp('p', 4))
    expect(markup).toContain(cm.w(8))
    expect(markup).toContain(cm.h(8))
    expect(markup).toContain(cm.sp('mb', 2))
    expect(markup).toContain(cm.textSize('sm'))
    expect(markup).toContain(cm.fontWeight('semibold'))
    expect(markup).toContain(cm.sp('mb', 1))
    expect(markup).toContain(cm.sp('mb', 3))
    const withoutAction = renderEmptyState({
      title: 'Small',
      description: 'No items',
      size: 'sm',
    })
    expect(withoutAction).toContain(cm.sp('mb', 0))
  })

  it('applies medium spacing and typography for size="md"', () => {
    const cm = getClassMap()
    const markup = renderEmptyState({
      title: 'Medium empty',
      description: 'No items here',
      icon: raw('<i data-icon></i>'),
      action: raw('<button>Add</button>'),
      size: 'md',
    })
    expect(markup).toContain(cm.sp('p', 6))
    expect(markup).toContain(cm.w(12))
    expect(markup).toContain(cm.h(12))
    expect(markup).toContain(cm.sp('mb', 4))
    expect(markup).toContain(cm.textSize('lg'))
    expect(markup).toContain(cm.fontWeight('semibold'))
    expect(markup).toContain(cm.sp('mb', 1))
    const withoutAction = renderEmptyState({
      title: 'Medium',
      description: 'No items',
      size: 'md',
    })
    expect(withoutAction).toContain(cm.sp('mb', 0))
  })

  it('renders the requested heading element when headingLevel is set', () => {
    const markup = renderEmptyState({ title: 'Section empty', headingLevel: 2 })
    expect(markup).toContain('<h2')
    expect(markup).toContain('Section empty')
    expect(markup).not.toContain('<h3')
  })

  it('renders composable children directly inside the empty state', () => {
    const markup = renderEmptyState({
      className: 'composed-empty',
      children: raw('<div data-custom>Custom empty body</div>'),
    })
    expect(markup).toContain('composed-empty')
    expect(markup).toContain('data-custom')
    expect(markup).toContain('Custom empty body')
    expect(markup).not.toContain('<h3')
  })

  it('renders EmptyState compound sub-components with merged className and data-mol-id', () => {
    const ico = takeMarkup(
      mount(EmptyStateIcon, {
        target: document.body,
        props: { size: 'md', className: 'ico-cls', dataMolId: 'es-ico', children: 'I' },
      }),
    )
    const ttl = takeMarkup(
      mount(EmptyStateTitle, {
        target: document.body,
        props: {
          size: 'md',
          headingLevel: 2,
          className: 'ttl-cls',
          dataMolId: 'es-ttl',
          children: 'Empty title',
        },
      }),
    )
    const dsc = takeMarkup(
      mount(EmptyStateDescription, {
        target: document.body,
        props: { className: 'dsc-cls', dataMolId: 'es-dsc', children: 'Empty description' },
      }),
    )
    const act = takeMarkup(
      mount(EmptyStateActions, {
        target: document.body,
        props: {
          className: 'act-cls',
          dataMolId: 'es-act',
          children: raw('<button type="button">Create</button>'),
        },
      }),
    )
    expect(ico).toContain('ico-cls')
    expect(ico).toContain('data-mol-id="es-ico"')
    expect(ttl).toContain('<h2')
    expect(ttl).toContain('ttl-cls')
    expect(ttl).toContain('Empty title')
    expect(dsc).toContain('dsc-cls')
    expect(dsc).toContain('Empty description')
    expect(act).toContain('act-cls')
    expect(act).toContain('Create')
  })
})

describe('CtaCard', () => {
  it('renders the title inside an <h3>', () => {
    const markup = renderCtaCard({ title: 'Connect your bank' })
    expect(markup).toContain('<h3')
    expect(markup).toContain('Connect your bank')
  })

  it('renders the eyebrow when present and omits it otherwise', () => {
    expect(renderCtaCard({ title: 'T', eyebrow: 'NEW' })).toContain('NEW')
    expect(renderCtaCard({ title: 'T' })).not.toContain('NEW')
  })

  it('renders the description when present and omits it otherwise', () => {
    expect(renderCtaCard({ title: 'T', description: 'desc-x' })).toContain('desc-x')
    expect(renderCtaCard({ title: 'T' })).not.toContain('<p')
  })

  it('renders the action node when present and omits it otherwise', () => {
    const withAction = renderCtaCard({ title: 'T', action: raw('<button data-act></button>') })
    expect(withAction).toContain('data-act')
    expect(renderCtaCard({ title: 'T' })).not.toContain('data-act')
  })

  it('renders the media slot when present and omits it otherwise', () => {
    const withMedia = renderCtaCard({ title: 'T', media: raw('<img data-media />') })
    expect(withMedia).toContain('data-media')
    expect(renderCtaCard({ title: 'T' })).not.toContain('data-media')
  })

  it('sets data-mol-id and forwards className', () => {
    const markup = renderCtaCard({ title: 'T', dataMolId: 'cta-x', className: 'cta-cls' })
    expect(markup).toContain('data-mol-id="cta-x"')
    expect(markup).toContain('cta-cls')
  })

  it('renders composable children directly inside the CTA card', () => {
    const markup = renderCtaCard({
      className: 'composed-cta',
      children: raw('<div data-custom>Custom CTA content</div>'),
    })
    expect(markup).toContain('composed-cta')
    expect(markup).toContain('data-custom')
    expect(markup).toContain('Custom CTA content')
    expect(markup).not.toContain('<h3')
  })

  it('renders CtaCard compound sub-components with merged className and data-mol-id', () => {
    const med = takeMarkup(
      mount(CtaCardMedia, {
        target: document.body,
        props: { className: 'med-cls', dataMolId: 'cta-med', children: 'M' },
      }),
    )
    const bdy = takeMarkup(
      mount(CtaCardBody, {
        target: document.body,
        props: { className: 'bdy-cls', dataMolId: 'cta-bdy', children: 'B' },
      }),
    )
    const eye = takeMarkup(
      mount(CtaCardEyebrow, {
        target: document.body,
        props: { className: 'eye-cls', dataMolId: 'cta-eye', children: 'NEW' },
      }),
    )
    const ttl = takeMarkup(
      mount(CtaCardTitle, {
        target: document.body,
        props: { className: 'ttl-cls', dataMolId: 'cta-ttl', children: 'Upgrade' },
      }),
    )
    const dsc = takeMarkup(
      mount(CtaCardDescription, {
        target: document.body,
        props: { className: 'dsc-cls', dataMolId: 'cta-dsc', children: 'More features' },
      }),
    )
    const act = takeMarkup(
      mount(CtaCardActions, {
        target: document.body,
        props: {
          className: 'act-cls',
          dataMolId: 'cta-act',
          children: raw('<button type="button">Start</button>'),
        },
      }),
    )
    expect(med).toContain('med-cls')
    expect(bdy).toContain('bdy-cls')
    expect(eye).toContain('eye-cls')
    expect(ttl).toContain('ttl-cls')
    expect(ttl).toContain('data-mol-id="cta-ttl"')
    expect(ttl).toContain('Upgrade')
    expect(dsc).toContain('dsc-cls')
    expect(act).toContain('act-cls')
    expect(act).toContain('Start')
  })
})
