import { Fragment, type ReactNode } from 'react'

import { highlightMatches } from '@molecule/app-client-search'
import { getClassMap } from '@molecule/app-ui'
import { Text } from '@molecule/app-ui-react/elements'

/** Props for {@link Highlight}. */
export interface HighlightProps {
  /** The text to show. */
  text: string
  /** The matched terms to mark (a hit's `terms`). */
  terms: string[]
  /** Element tag used for matched segments. Defaults to `'mark'`. */
  as?: 'mark' | 'span'
  /** Optional trailing content rendered after the highlighted text. */
  children?: ReactNode
  /** Extra classes composed onto each matched segment. */
  className?: string
}

/**
 * Text with the matched terms marked: each term is marked where it starts a
 * word, case-insensitively, through the ClassMap's `resultMark`.
 *
 * @param props - The text, terms, and optional element tag / class name.
 * @returns The text with `<mark>` (or `<span>`) around each match.
 */
export function Highlight({
  text,
  terms,
  as = 'mark',
  children,
  className,
}: HighlightProps): React.JSX.Element {
  const cm = getClassMap()
  const markClass = cm.cn(cm.resultMark, className)
  return (
    <>
      {highlightMatches(text, terms).map((seg, i) =>
        seg.hit ? (
          <Text as={as} key={i} className={markClass}>
            {seg.text}
          </Text>
        ) : (
          <Fragment key={i}>{seg.text}</Fragment>
        ),
      )}
      {children}
    </>
  )
}
