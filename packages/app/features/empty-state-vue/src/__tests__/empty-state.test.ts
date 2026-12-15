// @vitest-environment jsdom
/**
 * Unit tests for the Vue `EmptyState` and `CtaCard` — a port of
 * `@molecule/app-empty-state-react/src/__tests__/empty-state.test.tsx`: the
 * same behavioral assertions, rendered with Vue in jsdom and asserted on the
 * markup the components produce.
 *
 * @module
 */

import { afterEach, describe, expect, it, vi } from 'vitest'

// A ClassMap proxy echoing each accessed member back as its token (e.g.
// `textCenter`), so tests can assert which cm.* class was applied without a
// real bond — the same mock the React tests use.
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
        return (...args: unknown[]) =>
          args.length > 0 && args.every((a) => typeof a === 'string' || typeof a === 'number')
            ? `${token}(${args.join(',')})`
            : token
      },
    }
    return new Proxy({}, handler)
  },
}))

import { type Component, createApp, defineComponent, h, type VNodeChild } from 'vue'

import {
  CtaCard,
  CtaCardActions,
  CtaCardBody,
  CtaCardDescription,
  CtaCardEyebrow,
  CtaCardMedia,
  CtaCardTitle,
} from '../CtaCard.js'
import {
  EmptyState,
  EmptyStateActions,
  EmptyStateDescription,
  EmptyStateIcon,
  EmptyStateTitle,
} from '../EmptyState.js'

afterEach(() => {
  document.body.innerHTML = ''
})

/**
 * Mounts a component in jsdom and returns the markup it produced.
 *
 * @param component - The component to mount.
 * @param props - The props to pass.
 * @param slots - Optional named/default slots.
 * @returns The rendered markup.
 */
const render = (
  component: Component,
  props: Record<string, unknown> = {},
  slots?: Record<string, () => VNodeChild[]>,
): string => {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const app = createApp(defineComponent({ render: () => h(component, props, slots) }))
  app.mount(host)
  const markup = host.innerHTML
  app.unmount()
  host.remove()
  return markup
}

describe('EmptyState', () => {
  it('renders the title inside an <h3>', () => {
    const markup = render(EmptyState, { title: 'No comments yet' })
    expect(markup).toContain('<h3')
    expect(markup).toContain('No comments yet')
  })

  it('renders the icon badge when an icon is given and omits it otherwise', () => {
    const withIcon = render(EmptyState, {
      title: 'T',
      icon: h('i', { 'data-icon': '' }),
    })
    expect(withIcon).toContain('data-icon=""')
    const without = render(EmptyState, { title: 'T' })
    expect(without).not.toContain('data-icon')
  })

  it('renders the description when present and omits it otherwise', () => {
    expect(render(EmptyState, { title: 'T', description: 'desc-x' })).toContain('desc-x')
    expect(render(EmptyState, { title: 'T' })).not.toContain('<p')
  })

  it('renders the action node', () => {
    const markup = render(EmptyState, {
      title: 'T',
      action: h('button', { 'data-act': '' }),
    })
    expect(markup).toContain('data-act=""')
  })

  it('sets data-mol-id and forwards className + iconWrapperClassName', () => {
    const markup = render(EmptyState, {
      title: 'T',
      icon: h('i'),
      dataMolId: 'empty-x',
      className: 'es-cls',
      iconWrapperClassName: 'icon-cls',
    })
    expect(markup).toContain('data-mol-id="empty-x"')
    expect(markup).toContain('es-cls')
    expect(markup).toContain('icon-cls')
  })

  it('applies compact spacing and typography for size="sm"', () => {
    const markup = render(EmptyState, {
      title: 'Small empty',
      description: 'No items here',
      icon: h('i', { 'data-icon': '' }),
      action: h('button', null, 'Add'),
      size: 'sm',
    })
    expect(markup).toContain('sp(p,4)')
    expect(markup).toContain('w(8)')
    expect(markup).toContain('h(8)')
    expect(markup).toContain('sp(mb,2)')
    expect(markup).toContain('textSize(sm)')
    expect(markup).toContain('fontWeight(semibold)')
    expect(markup).toContain('sp(mb,1)')
    expect(markup).toContain('sp(mb,3)')
    const withoutAction = render(EmptyState, {
      title: 'Small',
      description: 'No items',
      size: 'sm',
    })
    expect(withoutAction).toContain('sp(mb,0)')
  })

  it('applies medium spacing and typography for size="md"', () => {
    const markup = render(EmptyState, {
      title: 'Medium empty',
      description: 'No items here',
      icon: h('i', { 'data-icon': '' }),
      action: h('button', null, 'Add'),
      size: 'md',
    })
    expect(markup).toContain('sp(p,6)')
    expect(markup).toContain('w(12)')
    expect(markup).toContain('h(12)')
    expect(markup).toContain('sp(mb,4)')
    expect(markup).toContain('textSize(lg)')
    expect(markup).toContain('fontWeight(semibold)')
    expect(markup).toContain('sp(mb,1)')
    const withoutAction = render(EmptyState, {
      title: 'Medium',
      description: 'No items',
      size: 'md',
    })
    expect(withoutAction).toContain('sp(mb,0)')
  })

  it('renders the requested heading element when headingLevel is set', () => {
    const markup = render(EmptyState, { title: 'Section empty', headingLevel: 2 })
    expect(markup).toContain('<h2')
    expect(markup).toContain('Section empty')
    expect(markup).not.toContain('<h3')
  })

  it('renders composable children directly inside the empty state', () => {
    const markup = render(
      EmptyState,
      { className: 'composed-empty' },
      { default: () => [h('div', { 'data-custom': '' }, 'Custom empty body')] },
    )
    expect(markup).toContain('composed-empty')
    expect(markup).toContain('data-custom=""')
    expect(markup).toContain('Custom empty body')
    expect(markup).not.toContain('<h3')
  })

  it('renders EmptyState compound sub-components with merged className and data-mol-id', () => {
    const markup = render(
      EmptyState,
      { size: 'md', dataMolId: 'es-root' },
      {
        default: () => [
          h(EmptyStateIcon, { size: 'md', className: 'ico-cls', dataMolId: 'es-ico' }, () => ['I']),
          h(
            EmptyStateTitle,
            { size: 'md', headingLevel: 2, className: 'ttl-cls', dataMolId: 'es-ttl' },
            () => ['Empty title'],
          ),
          h(EmptyStateDescription, { className: 'dsc-cls', dataMolId: 'es-dsc' }, () => [
            'Empty description',
          ]),
          h(EmptyStateActions, { className: 'act-cls', dataMolId: 'es-act' }, () => [
            h('button', { type: 'button' }, 'Create'),
          ]),
        ],
      },
    )
    expect(markup).toContain('ico-cls')
    expect(markup).toContain('data-mol-id="es-ico"')
    expect(markup).toContain('<h2')
    expect(markup).toContain('ttl-cls')
    expect(markup).toContain('Empty title')
    expect(markup).toContain('dsc-cls')
    expect(markup).toContain('Empty description')
    expect(markup).toContain('act-cls')
    expect(markup).toContain('Create')
  })
})

describe('CtaCard', () => {
  it('renders the title inside an <h3>', () => {
    const markup = render(CtaCard, { title: 'Connect your bank' })
    expect(markup).toContain('<h3')
    expect(markup).toContain('Connect your bank')
  })

  it('renders the eyebrow when present and omits it otherwise', () => {
    expect(render(CtaCard, { title: 'T', eyebrow: 'NEW' })).toContain('NEW')
    expect(render(CtaCard, { title: 'T' })).not.toContain('NEW')
  })

  it('renders the description when present and omits it otherwise', () => {
    expect(render(CtaCard, { title: 'T', description: 'desc-x' })).toContain('desc-x')
    expect(render(CtaCard, { title: 'T' })).not.toContain('<p')
  })

  it('renders the action node when present and omits it otherwise', () => {
    const withAction = render(CtaCard, { title: 'T', action: h('button', { 'data-act': '' }) })
    expect(withAction).toContain('data-act=""')
    expect(render(CtaCard, { title: 'T' })).not.toContain('data-act')
  })

  it('renders the media slot when present and omits it otherwise', () => {
    const withMedia = render(CtaCard, { title: 'T', media: h('img', { 'data-media': '' }) })
    expect(withMedia).toContain('data-media=""')
    expect(render(CtaCard, { title: 'T' })).not.toContain('data-media')
  })

  it('sets data-mol-id and forwards className', () => {
    const markup = render(CtaCard, { title: 'T', dataMolId: 'cta-x', className: 'cta-cls' })
    expect(markup).toContain('data-mol-id="cta-x"')
    expect(markup).toContain('cta-cls')
  })

  it('renders composable children directly inside the CTA card', () => {
    const markup = render(
      CtaCard,
      { className: 'composed-cta' },
      { default: () => [h('div', { 'data-custom': '' }, 'Custom CTA content')] },
    )
    expect(markup).toContain('composed-cta')
    expect(markup).toContain('data-custom=""')
    expect(markup).toContain('Custom CTA content')
    expect(markup).not.toContain('<h3')
  })

  it('renders CtaCard compound sub-components with merged className and data-mol-id', () => {
    const markup = render(
      CtaCard,
      { layout: 'horizontal', dataMolId: 'cta-root' },
      {
        default: () => [
          h(CtaCardMedia, { className: 'med-cls', dataMolId: 'cta-med' }, () => ['M']),
          h(CtaCardBody, { className: 'bdy-cls', dataMolId: 'cta-bdy' }, () => [
            h(CtaCardEyebrow, { className: 'eye-cls', dataMolId: 'cta-eye' }, () => ['NEW']),
            h(CtaCardTitle, { className: 'ttl-cls', dataMolId: 'cta-ttl' }, () => ['Upgrade']),
            h(CtaCardDescription, { className: 'dsc-cls', dataMolId: 'cta-dsc' }, () => [
              'More features',
            ]),
            h(CtaCardActions, { className: 'act-cls', dataMolId: 'cta-act' }, () => [
              h('button', { type: 'button' }, 'Start'),
            ]),
          ]),
        ],
      },
    )
    expect(markup).toContain('med-cls')
    expect(markup).toContain('bdy-cls')
    expect(markup).toContain('eye-cls')
    expect(markup).toContain('ttl-cls')
    expect(markup).toContain('dsc-cls')
    expect(markup).toContain('act-cls')
    expect(markup).toContain('data-mol-id="cta-ttl"')
    expect(markup).toContain('Upgrade')
    expect(markup).toContain('Start')
  })
})
