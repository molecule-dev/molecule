/**
 * `@molecule/app-job-listing-row-react` cases: the job-board listing row.
 *
 * @module
 */

import type { FeatureCases } from '../spec.js'

/** A leading logo, the way a caller fills the `leading` slot. */
const leading = [{ tag: 'span', attrs: { 'data-leading': '' }, children: ['AC'] }]

/** An actions cluster: one button, the way a caller fills the `actions` slot. */
const actions = [
  {
    tag: 'button',
    attrs: { type: 'button', 'data-actions': '' },
    children: ['Apply'],
  },
]

/** Tag chips, the way a caller fills the `tags` slot. */
const tags = [
  { tag: 'span', attrs: { 'data-tag': '' }, children: ['Remote'] },
  { tag: 'span', attrs: { 'data-tag': '' }, children: ['React'] },
]

/** `@molecule/app-job-listing-row-react`. */
export const jobListingRowFeature: FeatureCases = {
  package: '@molecule/app-job-listing-row-react',
  families: [
    {
      component: 'JobListingRow',
      cases: [
        { name: 'title only', props: { title: 'Senior Frontend Engineer' } },
        {
          name: 'all meta fields',
          props: {
            title: 'Backend Engineer',
            company: 'Acme Corp',
            location: 'Remote · US',
            type: 'Full-time',
            salary: '$130k–$160k',
            postedAt: '2 days ago',
          },
        },
        {
          name: 'leading, tags and actions',
          props: { title: 'Platform Engineer' },
          slots: { leading, tags, actions },
        },
        {
          name: 'node title and company',
          slots: {
            title: [{ tag: 'strong', children: ['Staff Engineer'] }],
            company: [{ tag: 'em', children: ['Globex'] }],
          },
        },
        {
          name: 'everything together',
          props: {
            title: 'Senior Frontend Engineer',
            company: 'Acme Corp',
            location: 'Remote · US',
            type: 'Full-time',
            salary: '$130k–$160k',
            postedAt: '2 days ago',
            className: 'parity-token',
          },
          slots: { leading, tags, actions },
        },
        {
          name: 'empty strings omit their branches',
          props: {
            title: 'T',
            company: '',
            location: '',
            type: '',
            salary: '',
            postedAt: '',
          },
        },
        {
          name: 'click calls onClick',
          props: { title: 'T' },
          callbacks: ['onClick'],
          interactions: [{ type: 'click', selector: '[data-mol-id="job-listing-row-open"]' }],
        },
        {
          name: 'clicking an inner control does not call onClick',
          props: { title: 'T' },
          slots: { actions, tags },
          callbacks: ['onClick'],
          interactions: [
            { type: 'click', selector: '[data-actions]' },
            { type: 'click', selector: '[data-tag]' },
          ],
        },
        {
          name: 'clickable row forwards className',
          props: { title: 'T', className: 'parity-token' },
          callbacks: ['onClick'],
        },
        {
          name: 'props change adds meta and drops leading',
          props: { title: 'T', leading: 'AC' },
          interactions: [
            { type: 'props', props: { leading: '', company: 'Acme Corp', salary: '$120k' } },
          ],
        },
        {
          name: 'children only',
          props: { className: 'parity-token' },
          children: [{ tag: 'strong', children: ['Custom listing'] }],
        },
        {
          name: 'legacy fields alongside children',
          props: { company: 'Acme Corp', location: 'Remote' },
          slots: { title: [{ tag: 'strong', children: ['Staff Engineer'] }] },
          children: [{ tag: 'span', children: ['Recently updated'] }],
        },
        {
          name: 'composed job listing with clickable title and separate actions',
          callbacks: ['onClick'],
          children: [
            { component: 'JobListingRowLeading', children: leading },
            {
              component: 'JobListingRowBody',
              children: [
                { component: 'JobListingRowTitle', children: ['Staff Engineer'] },
                { component: 'JobListingRowCompany', children: ['Acme Corp'] },
                {
                  component: 'JobListingRowMeta',
                  children: [
                    { component: 'JobListingRowLocation', children: ['Remote'] },
                    { component: 'JobListingRowType', children: ['Full-time'] },
                    { component: 'JobListingRowSalary', children: ['$120k'] },
                    { component: 'JobListingRowPostedAt', children: ['Yesterday'] },
                  ],
                },
                { component: 'JobListingRowTags', children: tags },
              ],
            },
            { component: 'JobListingRowActions', children: actions },
          ],
          interactions: [
            { type: 'click', selector: '[data-actions]' },
            { type: 'click', selector: '[data-tag]' },
            { type: 'click', selector: '[data-mol-id="job-listing-row-open"]' },
          ],
        },
        {
          name: 'explicit accessible name with custom children',
          props: { ariaLabel: 'Open listing' },
          callbacks: ['onClick'],
          children: [{ tag: 'span', children: ['Custom listing'] }],
        },
        {
          name: 'default accessible name with custom children points at row content',
          callbacks: ['onClick'],
          children: [{ tag: 'span', children: ['Custom listing'] }],
        },
      ],
    },
    {
      component: 'JobListingRowLeading',
      cases: [
        {
          name: 'renders children with className and dataMolId',
          props: { className: 'parity-token', dataMolId: 'listing-leading' },
          children: leading,
        },
      ],
    },
    {
      component: 'JobListingRowBody',
      cases: [
        {
          name: 'renders children with className and dataMolId',
          props: { className: 'parity-token', dataMolId: 'listing-body' },
          children: [{ tag: 'span', children: ['Job listing body'] }],
        },
      ],
    },
    {
      component: 'JobListingRowTitle',
      cases: [
        {
          name: 'renders children with className and dataMolId',
          props: { className: 'parity-token', dataMolId: 'listing-title' },
          children: [{ tag: 'strong', children: ['Senior Engineer'] }],
        },
      ],
    },
    {
      component: 'JobListingRowCompany',
      cases: [
        {
          name: 'renders children with className and dataMolId',
          props: { className: 'parity-token', dataMolId: 'listing-company' },
          children: ['Acme Corp'],
        },
      ],
    },
    {
      component: 'JobListingRowMeta',
      cases: [
        {
          name: 'renders children with className and dataMolId',
          props: { className: 'parity-token', dataMolId: 'listing-meta' },
          children: [{ tag: 'span', children: ['Office'] }],
        },
      ],
    },
    {
      component: 'JobListingRowLocation',
      cases: [
        {
          name: 'renders children with className and dataMolId',
          props: { className: 'parity-token', dataMolId: 'listing-location' },
          children: ['Remote'],
        },
      ],
    },
    {
      component: 'JobListingRowType',
      cases: [
        {
          name: 'renders children with className and dataMolId',
          props: { className: 'parity-token', dataMolId: 'listing-type' },
          children: ['Full-time'],
        },
      ],
    },
    {
      component: 'JobListingRowSalary',
      cases: [
        {
          name: 'renders children with className and dataMolId',
          props: { className: 'parity-token', dataMolId: 'listing-salary' },
          children: ['$120k'],
        },
      ],
    },
    {
      component: 'JobListingRowPostedAt',
      cases: [
        {
          name: 'renders children with className and dataMolId',
          props: { className: 'parity-token', dataMolId: 'listing-posted-at' },
          children: ['Yesterday'],
        },
      ],
    },
    {
      component: 'JobListingRowTags',
      cases: [
        {
          name: 'renders children with className and dataMolId',
          props: { className: 'parity-token', dataMolId: 'listing-tags' },
          children: tags,
        },
      ],
    },
    {
      component: 'JobListingRowActions',
      cases: [
        {
          name: 'renders children with className and dataMolId',
          props: { className: 'parity-token', dataMolId: 'listing-actions' },
          children: actions,
        },
      ],
    },
  ],
}
