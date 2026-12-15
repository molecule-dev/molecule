/**
 * `@molecule/app-comparison-row-react` cases: the period-over-period stat
 * comparison row.
 *
 * @module
 */

import type { FeatureCases } from '../spec.js'

/** `@molecule/app-comparison-row-react`. */
export const comparisonRowFeature: FeatureCases = {
  package: '@molecule/app-comparison-row-react',
  families: [
    {
      component: 'ComparisonRow',
      cases: [
        { name: 'label and current only', props: { label: 'Revenue', current: '$24,800' } },
        {
          name: 'previous value',
          props: { label: 'Revenue', current: '$24,800', previous: '$21,300' },
        },
        { name: 'positive delta', props: { label: 'Revenue', current: '$1', deltaPct: 16.4 } },
        { name: 'negative delta', props: { label: 'Revenue', current: '$1', deltaPct: -8 } },
        { name: 'zero delta', props: { label: 'Revenue', current: '$1', deltaPct: 0 } },
        {
          name: 'fractional negative delta',
          props: { label: 'Revenue', current: '$1', deltaPct: -3.2 },
        },
        {
          name: 'period label with everything',
          props: {
            label: 'Revenue',
            current: '$24,800',
            previous: '$21,300',
            deltaPct: 16.4,
            periodLabel: 'vs. last month',
          },
        },
        {
          name: 'className passthrough',
          props: { label: 'Revenue', current: '$1', className: 'parity-token' },
        },
        {
          name: 'node label, current, previous and period label',
          props: { deltaPct: 2 },
          slots: {
            label: [{ tag: 'strong', children: ['Revenue'] }],
            current: [{ tag: 'em', children: ['$24,800'] }],
            previous: [{ tag: 's', children: ['$21,300'] }],
            periodLabel: [{ tag: 'small', children: ['vs. last month'] }],
          },
        },
        {
          name: 'custom formatDelta with markup',
          props: {
            label: 'Revenue',
            current: '$1',
            deltaPct: 5,
            formatDelta: {
              $fn: 'fmt',
              nodes: [{ tag: 'strong', children: ['delta {0} pts'] }],
            },
          },
        },
        {
          name: 'custom formatDelta returning text',
          props: {
            label: 'Revenue',
            current: '$1',
            deltaPct: -12.5,
            formatDelta: { $fn: 'fmt', nodes: ['down {0}% to plan'] },
          },
        },
        {
          name: 'delta change flips arrow and color',
          props: { label: 'Revenue', current: '$1', deltaPct: 12 },
          interactions: [{ type: 'props', props: { deltaPct: -5 } }],
        },
        {
          name: 'a custom formatter follows the delta',
          props: {
            label: 'Revenue',
            current: '$1',
            deltaPct: 4,
            formatDelta: { $fn: 'fmt', nodes: ['delta {0}'] },
          },
          interactions: [{ type: 'props', props: { deltaPct: -6.5 } }],
        },
        {
          name: 'previous and period label appear',
          props: { label: 'Revenue', current: '$1' },
          interactions: [
            { type: 'props', props: { previous: '$2', periodLabel: 'vs. last week' } },
          ],
        },
        {
          name: 'delta appears on a later render',
          props: { label: 'Revenue', current: '$1' },
          interactions: [{ type: 'props', props: { deltaPct: -4 } }],
        },
        {
          name: 'composes children directly without legacy props',
          props: { className: 'parity-token' },
          children: [{ tag: 'span', attrs: { 'data-custom': '' }, children: ['Custom stat'] }],
        },
        {
          name: 'renders children alongside legacy props',
          props: { label: 'Revenue', current: '$1' },
          children: [{ tag: 'span', attrs: { 'data-extra': '' }, children: ['Extra'] }],
        },
      ],
    },
    {
      component: 'ComparisonRowHeader',
      cases: [
        {
          name: 'renders children with className and dataMolId',
          props: { className: 'parity-token', dataMolId: 'cr-header' },
          children: [{ tag: 'span', children: ['Revenue'] }],
        },
      ],
    },
    {
      component: 'ComparisonRowLabel',
      cases: [
        {
          name: 'renders children with className and dataMolId',
          props: { className: 'parity-token', dataMolId: 'cr-label' },
          children: ['Revenue'],
        },
      ],
    },
    {
      component: 'ComparisonRowPeriod',
      cases: [
        {
          name: 'renders children with className and dataMolId',
          props: { className: 'parity-token', dataMolId: 'cr-period' },
          children: ['vs. last month'],
        },
      ],
    },
    {
      component: 'ComparisonRowValues',
      cases: [
        {
          name: 'renders children with className and dataMolId',
          props: { className: 'parity-token', dataMolId: 'cr-values' },
          children: [{ tag: 'span', children: ['$24,800'] }],
        },
      ],
    },
    {
      component: 'ComparisonRowValue',
      cases: [
        {
          name: 'renders children with className and dataMolId',
          props: { className: 'parity-token', dataMolId: 'cr-value' },
          children: ['$24,800'],
        },
      ],
    },
    {
      component: 'ComparisonRowPrevious',
      cases: [
        {
          name: 'renders children with className and dataMolId',
          props: { className: 'parity-token', dataMolId: 'cr-prev' },
          children: ['$21,300'],
        },
      ],
    },
    {
      component: 'ComparisonRowDelta',
      cases: [
        {
          name: 'renders children with tone, className and dataMolId',
          props: { tone: 'success', className: 'parity-token', dataMolId: 'cr-delta' },
          children: ['▲ 16.4%'],
        },
        {
          name: 'renders children without tone',
          props: {},
          children: ['0.0%'],
        },
      ],
    },
  ],
}
