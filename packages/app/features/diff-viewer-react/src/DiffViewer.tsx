import { type JSX, type ReactNode, useMemo } from 'react'

import { getClassMap } from '@molecule/app-ui'
import { Box, Text } from '@molecule/app-ui-react/elements'

/** Props for {@link DiffViewer}. */
export interface DiffViewerProps {
  /** Original text. */
  before: string
  /** New text. */
  after: string
  /** Display mode. Defaults to `'unified'`. */
  mode?: 'unified' | 'split'
  /** Show line numbers. Defaults to true. */
  showLineNumbers?: boolean
  /** Optional filename / context label. */
  filename?: string
  /** Extra classes. */
  className?: string
  /** Extra content rendered inside the root container after the diff body. */
  children?: ReactNode
}

interface DiffLine {
  type: 'add' | 'remove' | 'context'
  text: string
}

/**
 * Compute a line-by-line diff between two strings using an LCS DP algorithm.
 * @param a
 * @param b
 */
function diffLines(a: string, b: string): DiffLine[] {
  const al = a.split('\n')
  const bl = b.split('\n')
  // Use a tiny LCS-ish O(n*m) DP — fine for small/medium diffs typical of UI use.
  const n = al.length,
    m = bl.length
  const dp = Array.from({ length: n + 1 }, () => new Array(m + 1).fill(0))
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i][j] = al[i] === bl[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1])
    }
  }
  const out: DiffLine[] = []
  let i = 0,
    j = 0
  while (i < n && j < m) {
    if (al[i] === bl[j]) {
      out.push({ type: 'context', text: al[i] })
      i++
      j++
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      out.push({ type: 'remove', text: al[i] })
      i++
    } else {
      out.push({ type: 'add', text: bl[j] })
      j++
    }
  }
  while (i < n) {
    out.push({ type: 'remove', text: al[i] })
    i++
  }
  while (j < m) {
    out.push({ type: 'add', text: bl[j] })
    j++
  }
  return out
}

const COLOR = {
  add: 'rgba(34,197,94,0.15)',
  remove: 'rgba(239,68,68,0.15)',
  context: 'transparent',
} as const
const SIGN = { add: '+', remove: '-', context: ' ' } as const

/**
 * Text diff viewer — unified or split layout with line-by-line
 * add/remove highlighting. Pure JS (no library) so apps don't pull
 * in megabytes for simple diffs.
 *
 * For large diffs (10k+ lines), wrap with virtualization upstream.
 * @param props - Component props (see {@link DiffViewerProps}).
 */
export function DiffViewer({
  before,
  after,
  mode = 'unified',
  showLineNumbers = true,
  filename,
  className,
  children,
}: DiffViewerProps): JSX.Element {
  const cm = getClassMap()
  const lines = useMemo(() => diffLines(before, after), [before, after])

  /**
   * Render a single diff row with background highlight, sign, and optional line number.
   * @param text
   * @param type
   * @param n
   * @param key - The row's React key, for a column that lists rows directly (the unified layout keys a wrapper).
   */
  function row(text: string, type: DiffLine['type'], n: number, key?: number): JSX.Element {
    return (
      <Box
        as="div"
        key={key}
        style={{ display: 'flex' }}
        webStyle={{ background: COLOR[type], fontFamily: 'monospace', fontSize: 12 }}
      >
        {showLineNumbers && (
          <Text as="span" style={{ width: 36, textAlign: 'right', opacity: 0.5, paddingRight: 6 }}>
            {n}
          </Text>
        )}
        <Text as="span" style={{ width: 16 }}>
          {SIGN[type]}
        </Text>
        <Text as="span" webStyle={{ whiteSpace: 'pre' }}>
          {text}
        </Text>
      </Box>
    )
  }

  return (
    <Box as="div" className={cm.cn(cm.stack(0 as const), className)}>
      {filename && (
        <Box
          as="header"
          className={cm.cn(
            cm.sp('px', 3),
            cm.sp('py', 1),
            cm.textSize('xs'),
            cm.fontWeight('semibold'),
          )}
        >
          {filename}
        </Box>
      )}
      {mode === 'unified' ? (
        <Box as="div">
          {lines.map((l, i) => (
            <Box as="div" key={i}>
              {row(l.text, l.type, i + 1)}
            </Box>
          ))}
        </Box>
      ) : (
        <Box as="div" className={cm.grid({ cols: 2, gap: 'xs' })}>
          <Box as="div">
            {lines
              .filter((l) => l.type !== 'add')
              .map((l, i) => row(l.text, l.type === 'remove' ? 'remove' : 'context', i + 1, i))}
          </Box>
          <Box as="div">
            {lines
              .filter((l) => l.type !== 'remove')
              .map((l, i) => row(l.text, l.type === 'add' ? 'add' : 'context', i + 1, i))}
          </Box>
        </Box>
      )}
      {children}
    </Box>
  )
}
