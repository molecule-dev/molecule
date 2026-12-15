/**
 * `@molecule/app-related-items-card-react` cases: the titled Card with a
 * header (icon, title, actions, "View all" link), a list of rendered items and
 * an empty state, in every prop branch.
 *
 * @module
 */

import type { FeatureCases } from '../spec.js'

/** Two items, each rendering its name and index through the render function. */
const items = [{ name: 'Deal A' }, { name: 'Deal B' }]

/** The required render function: one span per item, carrying the item and its index. */
const renderItem = {
  $fn: 'renderItem',
  nodes: [
    {
      tag: 'span',
      attrs: { 'data-item': '{0.name}', 'data-index': '{1}' },
      children: ['{0.name}'],
    },
  ],
}

/** A leading icon, the way a caller fills the `icon` slot. */
const icon = [{ tag: 'span', attrs: { 'data-icon': '' }, children: ['◆'] }]

/** A right-aligned header action, the way a caller fills the `headerActions` slot. */
const headerActions = [
  { tag: 'button', attrs: { 'data-actions': '', type: 'button' }, children: ['Add'] },
]

/** The empty state, the way a caller fills the `emptyState` slot. */
const emptyState = [{ tag: 'p', attrs: { 'data-empty': '' }, children: ['No related deals yet.'] }]

/**
 * A clickable row's inner control: React keeps the `<li>` a list item and
 * wraps the row content in a `role="button"` div when `onItemClick` is given
 * (Enter/Space activate it, and a click anywhere on the row's content lands on
 * it), and every framework does the same. The row content IS the control's
 * surface, so the steps target it, not the bare `<li>`.
 *
 * @param n - The row's 1-based position in the list.
 * @returns The CSS selector for that row's control.
 */
const rowControl = (n: number): string => `li:nth-child(${n}) [role="button"]`

/** `@molecule/app-related-items-card-react`. */
export const relatedItemsCardFeature: FeatureCases = {
  package: '@molecule/app-related-items-card-react',
  families: [
    {
      component: 'RelatedItemsCard',
      keyedLists: [{ prop: 'items', selector: 'li' }],
      cases: [
        { name: 'title and items', props: { title: 'Deals', items, renderItem } },
        {
          name: 'icon and header actions',
          props: { title: 'Deals', items, renderItem },
          slots: { icon, headerActions },
        },
        {
          name: 'view all link',
          props: { title: 'Deals', items, renderItem, viewAllHref: '/deals' },
        },
        {
          name: 'icon, header actions and view all',
          props: { title: 'Deals', items, renderItem, viewAllHref: '/deals' },
          slots: { icon, headerActions },
        },
        {
          name: 'empty list with an empty state',
          props: { title: 'Deals', items: [], renderItem },
          slots: { emptyState },
        },
        {
          name: 'empty list without an empty state',
          props: { title: 'Deals', items: [], renderItem },
        },
        {
          name: 'clickable rows call onItemClick',
          props: { title: 'Deals', items, renderItem },
          callbacks: ['onItemClick'],
          interactions: [
            { type: 'click', selector: rowControl(1) },
            { type: 'click', selector: rowControl(2) },
          ],
        },
        {
          name: 'enter key activates the row',
          props: { title: 'Deals', items, renderItem },
          callbacks: ['onItemClick'],
          interactions: [{ type: 'keydown', selector: rowControl(1), key: 'Enter' }],
        },
        {
          name: 'space key activates the row',
          props: { title: 'Deals', items, renderItem },
          callbacks: ['onItemClick'],
          interactions: [{ type: 'keydown', selector: rowControl(1), key: ' ' }],
        },
        {
          name: 'other keys are ignored',
          props: { title: 'Deals', items, renderItem },
          callbacks: ['onItemClick'],
          interactions: [
            { type: 'keydown', selector: rowControl(1), key: 'a' },
            { type: 'keydown', selector: rowControl(1), key: 'Tab' },
          ],
        },
        {
          name: 'class and mol id',
          props: {
            title: 'Deals',
            items,
            renderItem,
            className: 'parity-token',
            dataMolId: 'related-items',
          },
        },
        {
          name: 'node title and node empty state',
          props: { items: [], renderItem },
          slots: {
            title: [{ tag: 'strong', children: ['Deals'] }],
            emptyState,
          },
        },
        {
          name: 'empty title text',
          props: { title: '', items, renderItem },
        },
        {
          name: 'falsy view all href renders no link',
          props: { title: 'Deals', items, renderItem, viewAllHref: '' },
        },
        {
          name: 'props change swaps title and items',
          props: { title: 'Deals', items, renderItem },
          interactions: [
            { type: 'props', props: { title: 'Contacts', items: [{ name: 'Note A' }] } },
          ],
        },
        {
          name: 'props change empties the list',
          props: { title: 'Deals', items, renderItem },
          slots: { emptyState },
          interactions: [{ type: 'props', props: { items: [] } }],
        },
        {
          name: 'props change adds the view all link',
          props: { title: 'Deals', items, renderItem },
          interactions: [{ type: 'props', props: { viewAllHref: '/all' } }],
        },
        {
          name: 'props change turns the rows clickable',
          props: { title: 'Deals', items, renderItem },
          callbacks: ['onItemClick'],
          interactions: [
            { type: 'props', props: { onItemClick: { $callback: 'onItemClick' } } },
            { type: 'click', selector: rowControl(1) },
          ],
        },
        {
          name: 'children below the legacy content',
          props: { title: 'Deals', items, renderItem },
          children: [{ tag: 'div', attrs: { 'data-footer': '' }, children: ['Footer note'] }],
        },
        {
          name: 'arbitrary children without legacy props',
          props: { className: 'parity-token', dataMolId: 'related-custom' },
          children: [{ tag: 'div', attrs: { 'data-custom': '' }, children: ['Custom body'] }],
        },
        {
          name: 'composed with compound sub-components as children',
          children: [
            {
              component: 'RelatedItemsCardHeader',
              children: [
                {
                  component: 'RelatedItemsCardHeading',
                  children: [{ component: 'RelatedItemsCardTitle', children: ['Deals'] }],
                },
                { component: 'RelatedItemsCardActions', children: ['Add'] },
              ],
            },
            {
              component: 'RelatedItemsCardList',
              children: [{ component: 'RelatedItemsCardItem', children: ['Deal A'] }],
            },
            { component: 'RelatedItemsCardEmpty', children: ['None'] },
          ],
        },
      ],
    },
    {
      component: 'RelatedItemsCardHeader',
      cases: [
        {
          name: 'children with className and data-mol-id',
          props: { className: 'parity-token', dataMolId: 'ric-header' },
          children: ['Header'],
        },
      ],
    },
    {
      component: 'RelatedItemsCardHeading',
      cases: [
        {
          name: 'children with className and data-mol-id',
          props: { className: 'parity-token', dataMolId: 'ric-heading' },
          children: ['Heading'],
        },
      ],
    },
    {
      component: 'RelatedItemsCardTitle',
      cases: [
        {
          name: 'children with className and data-mol-id',
          props: { className: 'parity-token', dataMolId: 'ric-title' },
          children: ['Deals'],
        },
      ],
    },
    {
      component: 'RelatedItemsCardActions',
      cases: [
        {
          name: 'children with className and data-mol-id',
          props: { className: 'parity-token', dataMolId: 'ric-actions' },
          children: ['Add'],
        },
      ],
    },
    {
      component: 'RelatedItemsCardList',
      cases: [
        {
          name: 'children with className and data-mol-id',
          props: { className: 'parity-token', dataMolId: 'ric-list' },
          children: [{ tag: 'li', children: ['Item'] }],
        },
      ],
    },
    {
      component: 'RelatedItemsCardItem',
      cases: [
        {
          name: 'children with className and data-mol-id',
          props: { className: 'parity-token', dataMolId: 'ric-item' },
          children: ['Deal A'],
          a11y: {
            expect: ['listitem'],
            reason:
              'The case mounts a standalone <li> part on its own, outside the <ul> of RelatedItemsCardList',
          },
        },
      ],
    },
    {
      component: 'RelatedItemsCardEmpty',
      cases: [
        {
          name: 'children with className and data-mol-id',
          props: { className: 'parity-token', dataMolId: 'ric-empty' },
          children: ['No related items'],
        },
      ],
    },
  ],
}
