/**
 * `@molecule/app-pull-to-refresh-react` cases: the `<PullToRefresh>` wrapper
 * and its framework-neutral gesture helpers (`createPullToRefresh`,
 * `startsInScrolledContainer`).
 *
 * @module
 */

import type { FeatureCases } from '../spec.js'

/** `@molecule/app-pull-to-refresh-react`. */
export const pullToRefreshFeature: FeatureCases = {
  package: '@molecule/app-pull-to-refresh-react',
  families: [
    {
      component: 'PullToRefresh',
      cases: [
        {
          name: 'idle with content',
          callbacks: ['onRefresh'],
          children: ['Inbox'],
        },
        {
          name: 'custom class and labels',
          props: {
            className: 'ptr-wrap',
            threshold: 64,
            slack: 8,
            cooldownMs: 500,
            pullLabel: 'Drag down',
            releaseLabel: 'Let go',
            refreshingLabel: 'Loading…',
          },
          callbacks: ['onRefresh'],
          children: ['Messages'],
        },
        {
          name: 'disabled',
          props: { disabled: true },
          callbacks: ['onRefresh'],
          children: ['Static content'],
        },
        {
          name: 'threshold trigger mode',
          props: { triggerMode: 'threshold' },
          callbacks: ['onRefresh'],
          children: ['Feed'],
        },
      ],
    },
  ],
  values: [{ export: 'startsInScrolledContainer', calls: [[null]] }],
  frameworkShaped: {
    createPullToRefresh:
      'Returns a stateful DOM touch-controller handle ({ getState, destroy }) verified directly in each framework package unit suite.',
  },
}
