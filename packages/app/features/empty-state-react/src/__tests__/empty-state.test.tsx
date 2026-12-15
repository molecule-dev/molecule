import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'

// `getClassMap()` → a Proxy: every access yields its key as a token — callable
// for method-style props (`cm.sp('p', 12)`) and also usable bare (`cm.textCenter`).
// `cn(...)` joins tokens, calling any function-valued args first.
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

const {
  CtaCard,
  CtaCardActions,
  CtaCardBody,
  CtaCardDescription,
  CtaCardEyebrow,
  CtaCardMedia,
  CtaCardTitle,
} = await import('../CtaCard.js')
const { EmptyState, EmptyStateActions, EmptyStateDescription, EmptyStateIcon, EmptyStateTitle } =
  await import('../EmptyState.js')

const html = (el: Parameters<typeof renderToStaticMarkup>[0]): string => renderToStaticMarkup(el)

describe('EmptyState', () => {
  it('renders the title inside an <h3>', () => {
    const markup = html(createElement(EmptyState, { title: 'No comments yet' }))
    expect(markup).toContain('<h3')
    expect(markup).toContain('No comments yet')
  })

  it('renders the icon badge when an icon is given and omits it otherwise', () => {
    const withIcon = html(
      createElement(EmptyState, { title: 'T', icon: createElement('i', { 'data-icon': '' }) }),
    )
    expect(withIcon).toContain('data-icon=""')
    const without = html(createElement(EmptyState, { title: 'T' }))
    expect(without).not.toContain('data-icon')
  })

  it('renders the description when present and omits it otherwise', () => {
    expect(html(createElement(EmptyState, { title: 'T', description: 'desc-x' }))).toContain(
      'desc-x',
    )
    expect(html(createElement(EmptyState, { title: 'T' }))).not.toContain('<p')
  })

  it('renders the action node', () => {
    const markup = html(
      createElement(EmptyState, {
        title: 'T',
        action: createElement('button', { 'data-act': '' }),
      }),
    )
    expect(markup).toContain('data-act=""')
  })

  it('sets data-mol-id and forwards className + iconWrapperClassName', () => {
    const markup = html(
      createElement(EmptyState, {
        title: 'T',
        icon: createElement('i'),
        dataMolId: 'empty-x',
        className: 'es-cls',
        iconWrapperClassName: 'icon-cls',
      }),
    )
    expect(markup).toContain('data-mol-id="empty-x"')
    expect(markup).toContain('es-cls')
    expect(markup).toContain('icon-cls')
  })

  it('applies compact spacing and typography for size="sm"', () => {
    const markup = html(
      createElement(EmptyState, {
        title: 'Small empty',
        description: 'No items here',
        icon: createElement('i', { 'data-icon': '' }),
        action: createElement('button', null, 'Add'),
        size: 'sm',
      }),
    )
    expect(markup).toContain('sp(p,4)')
    expect(markup).toContain('w(8)')
    expect(markup).toContain('h(8)')
    expect(markup).toContain('sp(mb,2)')
    expect(markup).toContain('textSize(sm)')
    expect(markup).toContain('fontWeight(semibold)')
    expect(markup).toContain('sp(mb,1)')
    expect(markup).toContain('sp(mb,3)')
    const withoutAction = html(
      createElement(EmptyState, { title: 'Small', description: 'No items', size: 'sm' }),
    )
    expect(withoutAction).toContain('sp(mb,0)')
  })

  it('applies medium spacing and typography for size="md"', () => {
    const markup = html(
      createElement(EmptyState, {
        title: 'Medium empty',
        description: 'No items here',
        icon: createElement('i', { 'data-icon': '' }),
        action: createElement('button', null, 'Add'),
        size: 'md',
      }),
    )
    expect(markup).toContain('sp(p,6)')
    expect(markup).toContain('w(12)')
    expect(markup).toContain('h(12)')
    expect(markup).toContain('sp(mb,4)')
    expect(markup).toContain('textSize(lg)')
    expect(markup).toContain('fontWeight(semibold)')
    expect(markup).toContain('sp(mb,1)')
    const withoutAction = html(
      createElement(EmptyState, { title: 'Medium', description: 'No items', size: 'md' }),
    )
    expect(withoutAction).toContain('sp(mb,0)')
  })

  it('renders the requested heading element when headingLevel is set', () => {
    const markup = html(createElement(EmptyState, { title: 'Section empty', headingLevel: 2 }))
    expect(markup).toContain('<h2')
    expect(markup).toContain('Section empty')
    expect(markup).not.toContain('<h3')
  })

  it('renders composable children directly inside the empty state', () => {
    const markup = html(
      createElement(
        EmptyState,
        { className: 'composed-empty' },
        createElement('div', { 'data-custom': '' }, 'Custom empty body'),
      ),
    )
    expect(markup).toContain('composed-empty')
    expect(markup).toContain('data-custom=""')
    expect(markup).toContain('Custom empty body')
    expect(markup).not.toContain('<h3')
  })

  it('renders EmptyState compound sub-components with merged className and data-mol-id', () => {
    const markup = html(
      createElement(
        EmptyState,
        { size: 'md', dataMolId: 'es-root' },
        createElement(
          EmptyStateIcon,
          { size: 'md', className: 'ico-cls', dataMolId: 'es-ico' },
          'I',
        ),
        createElement(
          EmptyStateTitle,
          { size: 'md', headingLevel: 2, className: 'ttl-cls', dataMolId: 'es-ttl' },
          'Empty title',
        ),
        createElement(
          EmptyStateDescription,
          { className: 'dsc-cls', dataMolId: 'es-dsc' },
          'Empty description',
        ),
        createElement(
          EmptyStateActions,
          { className: 'act-cls', dataMolId: 'es-act' },
          createElement('button', { type: 'button' }, 'Create'),
        ),
      ),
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
    const markup = html(createElement(CtaCard, { title: 'Connect your bank' }))
    expect(markup).toContain('<h3')
    expect(markup).toContain('Connect your bank')
  })

  it('renders the eyebrow when present and omits it otherwise', () => {
    expect(html(createElement(CtaCard, { title: 'T', eyebrow: 'NEW' }))).toContain('NEW')
    expect(html(createElement(CtaCard, { title: 'T' }))).not.toContain('NEW')
  })

  it('renders the description when present and omits it otherwise', () => {
    expect(html(createElement(CtaCard, { title: 'T', description: 'desc-x' }))).toContain('desc-x')
    expect(html(createElement(CtaCard, { title: 'T' }))).not.toContain('<p')
  })

  it('renders the action node when present and omits it otherwise', () => {
    const withAction = html(
      createElement(CtaCard, { title: 'T', action: createElement('button', { 'data-act': '' }) }),
    )
    expect(withAction).toContain('data-act=""')
    expect(html(createElement(CtaCard, { title: 'T' }))).not.toContain('data-act')
  })

  it('renders the media slot when present and omits it otherwise', () => {
    const withMedia = html(
      createElement(CtaCard, { title: 'T', media: createElement('img', { 'data-media': '' }) }),
    )
    expect(withMedia).toContain('data-media=""')
    expect(html(createElement(CtaCard, { title: 'T' }))).not.toContain('data-media')
  })

  it('sets data-mol-id and forwards className', () => {
    const markup = html(
      createElement(CtaCard, { title: 'T', dataMolId: 'cta-x', className: 'cta-cls' }),
    )
    expect(markup).toContain('data-mol-id="cta-x"')
    expect(markup).toContain('cta-cls')
  })

  it('renders composable children directly inside the CTA card', () => {
    const markup = html(
      createElement(
        CtaCard,
        { className: 'composed-cta' },
        createElement('div', { 'data-custom': '' }, 'Custom CTA content'),
      ),
    )
    expect(markup).toContain('composed-cta')
    expect(markup).toContain('data-custom=""')
    expect(markup).toContain('Custom CTA content')
    expect(markup).not.toContain('<h3')
  })

  it('renders CtaCard compound sub-components with merged className and data-mol-id', () => {
    const markup = html(
      createElement(
        CtaCard,
        { layout: 'horizontal', dataMolId: 'cta-root' },
        createElement(CtaCardMedia, { className: 'med-cls', dataMolId: 'cta-med' }, 'M'),
        createElement(
          CtaCardBody,
          { className: 'bdy-cls', dataMolId: 'cta-bdy' },
          createElement(CtaCardEyebrow, { className: 'eye-cls', dataMolId: 'cta-eye' }, 'NEW'),
          createElement(CtaCardTitle, { className: 'ttl-cls', dataMolId: 'cta-ttl' }, 'Upgrade'),
          createElement(
            CtaCardDescription,
            { className: 'dsc-cls', dataMolId: 'cta-dsc' },
            'More features',
          ),
          createElement(
            CtaCardActions,
            { className: 'act-cls', dataMolId: 'cta-act' },
            createElement('button', { type: 'button' }, 'Start'),
          ),
        ),
      ),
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
