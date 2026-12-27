/**
 * Code-split lazy React component entry for `@molecule/app-markdown-react-markdown`.
 *
 * Dynamically imports `./component.js` (`react-markdown` + `remark-gfm`, with zero
 * `react-dom/server` dependency) behind a `<Suspense>` boundary so the Markdown parser
 * stays out of the initial application bundle chunk.
 *
 * @module
 */

import * as React from 'react'
import { lazy, Suspense } from 'react'

import type { MarkdownContentProps } from './component.js'

export type { MarkdownContentProps } from './component.js'

/** Props for the code-split {@link MarkdownContent} wrapper. */
export interface LazyMarkdownContentProps extends MarkdownContentProps {
  /** Optional fallback shown while the Markdown renderer chunk loads. Defaults to `null`. */
  fallback?: React.ReactNode
}

const LazyMarkdownImpl = lazy(() =>
  import('./component.js').then((mod) => ({ default: mod.MarkdownContent })),
)

/**
 * Code-split drop-in replacement for `<MarkdownContent />` that keeps `react-markdown`
 * and `remark-gfm` out of the app's initial entry chunk.
 *
 * @param props - Markdown rendering props plus an optional Suspense `fallback`.
 * @returns A `<Suspense>`-wrapped lazy Markdown component.
 */
export function MarkdownContent({
  fallback = null,
  ...props
}: LazyMarkdownContentProps): React.JSX.Element {
  return (
    <Suspense fallback={fallback}>
      <LazyMarkdownImpl {...props} />
    </Suspense>
  )
}
