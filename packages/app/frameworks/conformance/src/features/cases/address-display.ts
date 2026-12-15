/**
 * `@molecule/app-address-display-react` cases: the formatted address card —
 * multi-line or inline, with name, phone, leading icon and action slots.
 *
 * @module
 */

import type { FeatureCases } from '../spec.js'

const address = {
  line1: '123 Main St',
  line2: 'Suite 4',
  city: 'Springfield',
  state: 'IL',
  postalCode: '62704',
  country: 'USA',
}

/** `@molecule/app-address-display-react`. */
export const addressDisplayFeature: FeatureCases = {
  package: '@molecule/app-address-display-react',
  families: [
    {
      component: 'AddressDisplay',
      cases: [
        { name: 'full address, multi-line', props: { address } },
        { name: 'inline joins one line', props: { address, inline: true } },
        {
          name: 'inline toggles from multi-line',
          props: { address },
          interactions: [{ type: 'props', props: { inline: true } }],
        },
        { name: 'city and state only', props: { address: { city: 'Springfield', state: 'IL' } } },
        { name: 'postal code only', props: { address: { postalCode: '62704' } } },
        { name: 'empty address', props: { address: {} } },
        {
          name: 'name and phone link',
          props: { address, phone: '+15551234' },
          slots: { name: ['Acme HQ'] },
        },
        {
          name: 'name as an element',
          props: { address },
          slots: { name: [{ tag: 'strong', children: ['Acme'] }] },
        },
        {
          name: 'leading and actions slots',
          props: { address },
          slots: {
            leading: [{ tag: 'span', attrs: { 'data-leading': '' } }],
            actions: [{ tag: 'span', attrs: { 'data-actions': '' } }],
          },
        },
        {
          name: 'address changes',
          props: { address },
          interactions: [
            { type: 'props', props: { address: { city: 'Springfield', state: 'IL' } } },
          ],
        },
        {
          name: 'everything on, with className',
          props: { address, phone: '+1 555-867-5309', className: 'parity-token' },
          slots: {
            name: ['Jane Smith'],
            leading: [{ tag: 'span', attrs: { 'data-leading': '' } }],
            actions: [{ tag: 'span', attrs: { 'data-actions': '' } }],
          },
        },
        {
          name: 'composed with compound sub-components as children',
          props: { className: 'parity-token' },
          children: [
            {
              component: 'AddressDisplayLeading',
              props: { dataMolId: 'addr-leading' },
              children: [{ tag: 'span', attrs: { 'data-icon': '' }, children: ['📍'] }],
            },
            {
              component: 'AddressDisplayBody',
              children: [
                { component: 'AddressDisplayName', children: ['Acme HQ'] },
                {
                  component: 'AddressDisplayLines',
                  children: [{ tag: 'span', children: ['123 Main St'] }],
                },
              ],
            },
            {
              component: 'AddressDisplayActions',
              props: { dataMolId: 'addr-actions' },
              children: [{ tag: 'span', children: ['Edit'] }],
            },
          ],
        },
        {
          name: 'children alongside legacy props',
          props: { address },
          children: [{ tag: 'span', attrs: { 'data-extra': '' }, children: ['Verified'] }],
        },
      ],
    },
    {
      component: 'AddressDisplayLeading',
      cases: [
        { name: 'defaults', children: ['📍'] },
        {
          name: 'className and dataMolId',
          props: { className: 'parity-token', dataMolId: 'addr-leading' },
          children: ['📍'],
        },
      ],
    },
    {
      component: 'AddressDisplayBody',
      cases: [
        { name: 'defaults', children: ['123 Main St'] },
        {
          name: 'className and dataMolId',
          props: { className: 'parity-token', dataMolId: 'addr-body' },
          children: ['123 Main St'],
        },
      ],
    },
    {
      component: 'AddressDisplayName',
      cases: [
        { name: 'defaults', children: ['Acme HQ'] },
        {
          name: 'className and dataMolId',
          props: { className: 'parity-token', dataMolId: 'addr-name' },
          children: ['Acme HQ'],
        },
      ],
    },
    {
      component: 'AddressDisplayLines',
      cases: [
        { name: 'defaults', children: [{ tag: 'span', children: ['123 Main St'] }] },
        {
          name: 'className and dataMolId',
          props: { className: 'parity-token', dataMolId: 'addr-lines' },
          children: [{ tag: 'span', children: ['123 Main St'] }],
        },
      ],
    },
    {
      component: 'AddressDisplayActions',
      cases: [
        { name: 'defaults', children: ['Edit'] },
        {
          name: 'className and dataMolId',
          props: { className: 'parity-token', dataMolId: 'addr-actions' },
          children: ['Edit'],
        },
      ],
    },
  ],
}
