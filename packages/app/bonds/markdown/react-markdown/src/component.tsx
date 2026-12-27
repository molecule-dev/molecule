/**
 * Browser-only React component entry for `@molecule/app-markdown-react-markdown`.
 *
 * Renders Markdown directly to safe React elements via `react-markdown` + `remark-gfm`
 * without importing `react-dom/server` (`renderToStaticMarkup`).
 *
 * @module
 */

import type * as React from 'react'
import Markdown from 'react-markdown'
import remarkGfm from 'remark-gfm'

import { getClassMap, hasClassMap } from '@molecule/app-ui'

import { buildComponents, remarkHardBreaks } from './helpers.js'
import type { MarkdownPluginList } from './types.js'
import { createUrlTransform } from './url.js'

/** Props for {@link MarkdownContent}, a safe React component that renders Markdown without `dangerouslySetInnerHTML`. */
export interface MarkdownContentProps {
  /** Raw Markdown source to render safely as React elements. */
  markdown: string
  /**
   * The container's class list, usually one taken from `getClassMap()`. When left out, the
   * container takes the ClassMap's `prose`, so the styling decides what long-form text looks like;
   * with no ClassMap bonded it takes none.
   */
  className?: string
  /** Enable GitHub Flavored Markdown (tables, task lists, strikethrough). Defaults to `true`. */
  gfm?: boolean
  /** Convert soft line breaks into `<br>`. Defaults to `false`. */
  breaks?: boolean
  /** Target attribute for rendered links (`_blank` adds `rel="noopener noreferrer"`). Defaults to `'_self'`. */
  linkTarget?: '_blank' | '_self'
}

/**
 * Renders Markdown directly to safe React elements via `react-markdown` + `remark-gfm`
 * with strict URL sanitization and zero raw HTML execution (`rehype-raw` is never used).
 *
 * Prefer `<MarkdownContent markdown={body} />` in React apps over `render()` + `dangerouslySetInnerHTML`.
 *
 * @param props - Component props.
 * @returns A React element rendering the sanitized Markdown tree.
 */
export function MarkdownContent({
  markdown,
  className,
  gfm = true,
  breaks = false,
  linkTarget = '_self',
}: MarkdownContentProps): React.JSX.Element {
  const remarkPlugins: MarkdownPluginList = []
  if (gfm) {
    remarkPlugins.push(remarkGfm)
  }
  if (breaks) {
    remarkPlugins.push(remarkHardBreaks)
  }
  const components = buildComponents(linkTarget, undefined, undefined)
  // Long-form text looks the way the styling renders `prose`; a caller's class list replaces it,
  // and with no ClassMap bonded there is no styling to ask.
  const resolvedClassName = className ?? (hasClassMap() ? getClassMap().prose : undefined)
  return (
    <div className={resolvedClassName}>
      <Markdown
        remarkPlugins={remarkPlugins}
        urlTransform={createUrlTransform(true)}
        components={components}
      >
        {markdown}
      </Markdown>
    </div>
  )
}
