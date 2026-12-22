/**
 * Search-in-files panel — provides grep-like search and replace across the project sandbox.
 *
 * @module
 */

import { getIcon } from 'material-file-icons'
import type { JSX } from 'react'
import { memo, useCallback, useEffect, useRef, useState } from 'react'

import type { SearchResponse, SearchResult } from '@molecule/app-ide-panel-logic'
import { DEFAULT_SEARCH_EXCLUDED_DIRS } from '@molecule/app-ide-panel-logic'
import { getLogger } from '@molecule/app-logger'
import { useHttpClient, useThemeMode, useTranslation } from '@molecule/app-react'
import { useEffectEvent } from '@molecule/app-react/render'
import type { ColorVariant } from '@molecule/app-ui'
import { getClassMap } from '@molecule/app-ui'

import { useCoarsePointer, useNarrowViewport } from '../hooks/useViewport.js'
import type { SearchPanelProps } from '../types.js'

const logger = getLogger('search')

/**
 * Extract the filename from a full path for the file icon.
 * @param path - Full file path.
 * @returns The filename portion.
 */
function basename(path: string): string {
  return path.split('/').pop() ?? path
}

/**
 * File icon component reusing material-file-icons.
 * @param props - Component props.
 * @returns The file icon element.
 */
function FileTypeIcon({ name }: { name: string }): JSX.Element {
  const { svg } = getIcon(name)
  return (
    <span
      style={{ display: 'inline-flex', flexShrink: 0, width: '16px', height: '16px' }}
      dangerouslySetInnerHTML={{ __html: svg }}
    />
  )
}

/**
 * Glyph toggle for a search option (match case, whole word, regex, filters).
 *
 * Deliberately NOT a `cm.button()` CTA: these are dense glyph affordances that
 * sit in one strip under the search input — the same family as an editor's
 * `Aa`/`.*` toggles — and an `xs` design-system button (26px, 13px text) reads
 * as four competing actions beside the input. It keeps its compact box, but
 * every colour is a theme token and the coarse-pointer floor is
 * `cm.touchTargetCompact`, never a hand-rolled pixel min.
 *
 * @param props - Component props.
 */
const ToggleButton = memo(function ToggleButton({
  active,
  onClick,
  title,
  molId,
  children,
}: {
  active: boolean
  onClick: () => void
  title: string
  /** Stable id for agents/tests. */
  molId: string
  children: string
}): JSX.Element {
  const cm = getClassMap()
  return (
    <button
      type="button"
      title={title}
      // The glyph (`Aa`, `ab`, `.*`, `⋯`) is NOT the name: a screen reader would
      // announce "Aa, toggle button". The translated `title` is the accessible
      // name; the glyph itself is decorative.
      aria-label={title}
      aria-pressed={active}
      data-mol-id={molId}
      onClick={onClick}
      className={cm.touchTargetCompact}
      /* mol-bespoke-button: glyph TOGGLE (Aa / ab / .* / ⋯), not an action —
         four `xs` design-system buttons in this strip would read as four
         competing CTAs beside the search input. Compact monospace box; every
         colour is a theme token and the hit floor is cm.touchTargetCompact. */
      style={{
        padding: '2px 5px',
        fontSize: 11,
        fontFamily: 'monospace',
        border: '1px solid',
        borderColor: active ? 'var(--mol-color-primary, #4070e0)' : 'var(--color-border, #333)',
        borderRadius: 3,
        background: active
          ? 'color-mix(in srgb, var(--mol-color-primary, #4070e0) 20%, transparent)'
          : 'transparent',
        color: active
          ? 'var(--mol-color-primary, #4070e0)'
          : 'var(--mol-color-text-secondary, #888)',
        cursor: 'pointer',
        lineHeight: 1,
      }}
    >
      <span aria-hidden="true">{children}</span>
    </button>
  )
})

/**
 * The replace strip's action button — a real design-system CTA.
 *
 * @param props - Component props.
 */
const ActionButton = memo(function ActionButton({
  onClick,
  title,
  molId,
  color,
  children,
  disabled,
}: {
  onClick: () => void
  title: string
  /** Stable id for agents/tests. */
  molId: string
  /** Semantic CTA colour (DESIGN.md → CTA color semantics). */
  color: ColorVariant
  children: string
  disabled?: boolean
}): JSX.Element {
  const cm = getClassMap()
  return (
    <button
      type="button"
      title={title}
      data-mol-id={molId}
      onClick={onClick}
      disabled={disabled}
      className={cm.cn(
        cm.button({ variant: 'solid', color, size: 'xs' }),
        cm.touchTargetCompact,
        cm.shrink0,
      )}
    >
      {children}
    </button>
  )
})

/**
 * Collapsible result group for a single file.
 * @param props - Component props.
 */
const FileResultGroup = memo(function FileResultGroup({
  result,
  onResultClick,
  onReplaceInFile,
  isLight,
  showReplace,
}: {
  result: SearchResult
  onResultClick?: (path: string, line: number) => void
  onReplaceInFile?: (path: string) => void
  isLight: boolean
  showReplace: boolean
}): JSX.Element {
  const cm = getClassMap()
  const { t } = useTranslation()
  const [collapsed, setCollapsed] = useState(false)

  return (
    <div style={{ marginBottom: 2 }}>
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          background: isLight ? 'rgba(0,0,0,0.04)' : 'rgba(255,255,255,0.04)',
        }}
      >
        <button
          type="button"
          data-mol-id="search-file-toggle"
          aria-expanded={!collapsed}
          onClick={() => setCollapsed(!collapsed)}
          className={cm.touchTargetCompact}
          /* mol-bespoke-button: a result-list ROW (file path + match count) that
             collapses its group — a list item, not a CTA. */
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 4,
            flex: 1,
            padding: '3px 8px',
            border: 'none',
            background: 'transparent',
            color: 'var(--mol-color-text, currentColor)',
            cursor: 'pointer',
            fontSize: 12,
            textAlign: 'left',
            // Deliberately overrides the min-WIDTH half of touchTargetCompact:
            // this row already spans the panel, and it must be allowed to
            // shrink below its content for the path to ellipsize. The
            // min-HEIGHT half — the part that matters for a tap target — is
            // what the class is here for.
            minWidth: 0,
          }}
        >
          <span style={{ fontSize: 10, width: 12, textAlign: 'center', flexShrink: 0 }}>
            {collapsed ? '▶' : '▼'}
          </span>
          <FileTypeIcon name={basename(result.file)} />
          <span
            style={{
              flex: 1,
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
            }}
          >
            {result.file}
          </span>
          <span
            style={{
              fontSize: 10,
              padding: '1px 5px',
              borderRadius: 3,
              background: isLight ? 'rgba(0,0,0,0.08)' : 'rgba(255,255,255,0.1)',
              flexShrink: 0,
            }}
          >
            {result.matches.length}
          </span>
        </button>
        {showReplace && onReplaceInFile && (
          <button
            type="button"
            data-mol-id="search-replace-in-file"
            onClick={() => onReplaceInFile(result.file)}
            title={t('ide.search.replaceInFile', undefined, {
              defaultValue: 'Replace in this file',
            })}
            className={cm.cn(cm.touchTargetCompact, cm.shrink0)}
            /* mol-bespoke-button: icon-only ↻ affordance riding on a result
               row's right edge; a filled button here would outweigh the row it
               belongs to. Theme-token colour, ClassMap hit floor. */
            style={{
              padding: '2px 6px',
              marginRight: 4,
              border: 'none',
              background: 'transparent',
              color: 'var(--mol-color-text-secondary, #888)',
              cursor: 'pointer',
              fontSize: 11,
            }}
          >
            ↻
          </button>
        )}
      </div>
      {!collapsed &&
        result.matches.map((match) => (
          <button
            key={`${result.file}:${match.line}`}
            type="button"
            data-mol-id="search-match"
            onClick={() => onResultClick?.(result.file, match.line)}
            className={cm.touchTargetCompact}
            /* mol-bespoke-button: a match ROW — monospace line number + source
               line, a list item that opens the file at that line. */
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 6,
              width: '100%',
              padding: '2px 8px 2px 32px',
              border: 'none',
              background: 'transparent',
              color: 'var(--mol-color-text, currentColor)',
              cursor: 'pointer',
              fontSize: 12,
              textAlign: 'left',
              fontFamily: 'monospace',
            }}
            onMouseEnter={(e) => {
              e.currentTarget.style.background = isLight
                ? 'rgba(0,0,0,0.06)'
                : 'rgba(255,255,255,0.06)'
            }}
            onMouseLeave={(e) => {
              e.currentTarget.style.background = 'transparent'
            }}
          >
            <span
              style={{
                color: 'var(--mol-color-text-secondary, #888)',
                flexShrink: 0,
                minWidth: 30,
                textAlign: 'right',
              }}
            >
              {match.line}
            </span>
            <span
              style={{
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
              }}
            >
              {match.content}
            </span>
          </button>
        ))}
    </div>
  )
})

/**
 * Search-in-files panel for the IDE sidebar with find-and-replace support.
 *
 * @param props - Component props.
 * @returns The search panel element.
 */
export function SearchPanel({
  children,
  projectId,
  onResultClick,
  className,
  excludedDirs,
  onExcludedDirsChange,
  readOnly,
}: SearchPanelProps): JSX.Element {
  const cm = getClassMap()
  const { t } = useTranslation()
  const isLight = useThemeMode() === 'light'
  const http = useHttpClient()
  const isNarrow = useNarrowViewport()
  const isCoarse = useCoarsePointer()
  // iOS Safari zooms the whole page when a focused input's font-size is under
  // 16px — so every text input here bumps to 16px on phones/touch devices.
  // Desktop keeps the compact sizes unchanged.
  const inputFontSize = isNarrow || isCoarse ? 16 : 12
  const filterFontSize = isNarrow || isCoarse ? 16 : 11
  // The replace expand toggle (and the spacer that aligns the replace input
  // under the search input) widen together on touch-first devices.
  const replaceToggleWidth = isCoarse ? 36 : 14

  const [query, setQuery] = useState('')
  const [caseSensitive, setCaseSensitive] = useState(false)
  const [useRegex, setUseRegex] = useState(false)
  const [wholeWord, setWholeWord] = useState(false)
  const [includeGlob, setIncludeGlob] = useState('')
  const [excludeGlob, setExcludeGlob] = useState('')
  const [showFilters, setShowFilters] = useState(false)

  // Excluded-dirs editor (VS Code search.exclude): draft text tracks the prop
  // (comma-separated); commit on blur/Enter parses, dedupes, and hands the set
  // to the host to persist — the server applies it to every search surface.
  const effectiveExcluded = excludedDirs ?? [...DEFAULT_SEARCH_EXCLUDED_DIRS]
  // Seeded with the same normalization the prop-change branch below applies.
  const [excludedDirsDraft, setExcludedDirsDraft] = useState(() =>
    effectiveExcluded.filter(Boolean).join(', '),
  )
  const excludedPropKey = effectiveExcluded.join(',')
  // The host changed (or first answered) the persisted exclusion set: reset the
  // draft to it in the same render. This is React's documented "adjust state
  // when a prop changes" pattern — flipping it from an effect would render the
  // stale draft first and re-render again right after.
  const [prevExcludedPropKey, setPrevExcludedPropKey] = useState(excludedPropKey)
  if (prevExcludedPropKey !== excludedPropKey) {
    setPrevExcludedPropKey(excludedPropKey)
    setExcludedDirsDraft(excludedPropKey.split(',').filter(Boolean).join(', '))
  }
  const commitExcludedDirs = useCallback(() => {
    const dirs = [
      ...new Set(
        excludedDirsDraft
          .split(',')
          .map((d) => d.trim())
          .filter((d) => /^[A-Za-z0-9._-]+$/.test(d)),
      ),
    ]
    setExcludedDirsDraft(dirs.join(', '))
    if (dirs.join(',') !== excludedPropKey) onExcludedDirsChange?.(dirs)
    // The setter is listed with the values it is called alongside: the compiler
    // infers it as a dependency of this callback, so a list without it cannot be
    // preserved. Setters are stable, so including it changes nothing at runtime.
  }, [excludedDirsDraft, excludedPropKey, onExcludedDirsChange, setExcludedDirsDraft])
  const [results, setResults] = useState<SearchResult[]>([])
  const [totalCount, setTotalCount] = useState(0)
  const [truncated, setTruncated] = useState(false)
  const [loading, setLoading] = useState(false)
  const [searched, setSearched] = useState(false)
  // The request that failed last, shown in place of the results summary; a search that succeeds clears it.
  const [failure, setFailure] = useState<'search' | 'replace' | null>(null)

  // Replace state
  const [showReplace, setShowReplace] = useState(false)
  const [replacement, setReplacement] = useState('')
  const [replacing, setReplacing] = useState(false)
  const [confirmAll, setConfirmAll] = useState(false)

  const debounceRef = useRef<ReturnType<typeof setTimeout>>(undefined)
  const abortRef = useRef<AbortController>(undefined)
  const inputRef = useRef<HTMLInputElement>(null)

  // Focus the search input on mount
  useEffect(() => {
    inputRef.current?.focus()
  }, [])

  const doSearch = useCallback(
    async (pattern: string) => {
      if (!pattern.trim()) {
        setResults([])
        setTotalCount(0)
        setTruncated(false)
        setSearched(false)
        setFailure(null)
        return
      }

      // Abort previous in-flight search
      abortRef.current?.abort()
      const controller = new AbortController()
      abortRef.current = controller

      setLoading(true)
      try {
        const params = new URLSearchParams({ pattern })
        if (caseSensitive) params.set('caseSensitive', '1')
        if (useRegex) params.set('regex', '1')
        if (wholeWord) params.set('wholeWord', '1')
        if (includeGlob.trim()) params.set('include', includeGlob.trim())
        if (excludeGlob.trim()) params.set('exclude', excludeGlob.trim())

        const res = await http.get<SearchResponse>(
          `/projects/${projectId}/search?${params.toString()}`,
        )
        if (controller.signal.aborted) return
        setResults(res.data.results)
        setTotalCount(res.data.totalCount)
        setTruncated(res.data.truncated)
        setSearched(true)
        setFailure(null)
      } catch (error) {
        if (!controller.signal.aborted) {
          logger.warn('Search request failed', { error })
          setResults([])
          setTotalCount(0)
          setSearched(true)
          setFailure('search')
        }
      } finally {
        if (!controller.signal.aborted) setLoading(false)
      }
    },
    [projectId, http, caseSensitive, useRegex, wholeWord, includeGlob, excludeGlob],
  )

  // Debounced search on query change
  useEffect(() => {
    if (debounceRef.current) clearTimeout(debounceRef.current)
    debounceRef.current = setTimeout(() => doSearch(query), 300)
    return () => {
      if (debounceRef.current) clearTimeout(debounceRef.current)
    }
  }, [query, doSearch])

  // Re-search immediately when toggle options change (if we have a query). The
  // latest query and searcher are read through an Effect Event — they must not
  // retrigger this effect: typing already re-searches through the debounced effect above.
  const searchAgain = useEffectEvent(() => {
    if (query.trim()) void doSearch(query)
  })
  useEffect(() => {
    searchAgain()
  }, [caseSensitive, useRegex, wholeWord, includeGlob, excludeGlob])

  const doReplace = useCallback(
    async (targetFiles?: string[]) => {
      if (!query.trim()) return
      setReplacing(true)
      let replaceFailed = false
      try {
        await http.post(`/projects/${projectId}/replace`, {
          pattern: query,
          replacement,
          files: targetFiles,
          caseSensitive,
          regex: useRegex,
          wholeWord,
        })
      } catch (error) {
        logger.warn('Replace request failed', { error, files: targetFiles })
        replaceFailed = true
      }
      try {
        // Re-search to update results — after a failed replace too, since it may have changed some
        // files first (doSearch handles its own failure)
        await doSearch(query)
        // Unless the re-search failed too: the results then show nothing, and the search failure says so.
        if (replaceFailed) setFailure((current) => (current === 'search' ? current : 'replace'))
      } finally {
        setReplacing(false)
        setConfirmAll(false)
      }
    },
    [projectId, http, query, replacement, caseSensitive, useRegex, wholeWord, doSearch],
  )

  // Arm the two-step Replace All. `setConfirmAll` belongs in the list with
  // `confirmAll`: the compiler infers it as a dependency of this callback, and a
  // list without it cannot be preserved. Setters are stable, so it never
  // invalidates the memo.
  const handleReplaceAll = useCallback(() => {
    if (confirmAll) {
      doReplace()
    } else {
      setConfirmAll(true)
    }
  }, [confirmAll, doReplace, setConfirmAll])

  const handleReplaceInFile = useCallback(
    (file: string) => {
      doReplace([file])
    },
    [doReplace],
  )

  const fileCount = results.length

  return (
    <div
      className={cm.cn(className)}
      style={{ display: 'flex', flexDirection: 'column', height: '100%' }}
    >
      {/* Search input row */}
      <div style={{ padding: '8px 8px 4px 8px' }}>
        <div style={{ display: 'flex', gap: 4, alignItems: 'center' }}>
          {/* Replace expand toggle — hidden in read-only mode (bulk writes are editor work) */}
          {!readOnly && (
            <button
              type="button"
              data-mol-id="search-replace-toggle"
              aria-expanded={showReplace}
              onClick={() => {
                setShowReplace(!showReplace)
                setConfirmAll(false)
              }}
              title={t('ide.search.toggleReplace', undefined, { defaultValue: 'Toggle Replace' })}
              className={cm.cn(cm.touchTargetCompact, cm.shrink0)}
              /* mol-bespoke-button: icon-only ▶/▼ disclosure chevron in the
                 search input's left gutter; its width is the alignment column
                 the replace input lines up against. */
              style={{
                padding: 0,
                border: 'none',
                background: 'transparent',
                color: 'var(--mol-color-text-secondary, #888)',
                cursor: 'pointer',
                fontSize: 10,
                lineHeight: 1,
                // The chevron column's width is what the replace input aligns
                // against, so it is fixed here rather than by the tap-target
                // class's min-width.
                width: replaceToggleWidth,
                textAlign: 'center',
              }}
            >
              {showReplace ? '▼' : '▶'}
            </button>
          )}
          <input
            ref={inputRef}
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t('ide.search.placeholder', undefined, { defaultValue: 'Search' })}
            style={{
              flex: 1,
              padding: '4px 6px',
              fontSize: inputFontSize,
              border: '1px solid var(--color-border, #333)',
              borderRadius: 3,
              background: isLight ? '#fff' : 'rgba(255,255,255,0.06)',
              color: 'var(--mol-color-text, currentColor)',
              outline: 'none',
              minWidth: 0,
            }}
          />
          {query && (
            <button
              type="button"
              data-mol-id="search-clear"
              onClick={() => setQuery('')}
              title={t('ide.search.clear', undefined, { defaultValue: 'Clear' })}
              aria-label={t('ide.search.clear', undefined, { defaultValue: 'Clear' })}
              className={cm.cn(cm.touchTargetCompact, cm.shrink0)}
              /* mol-bespoke-button: icon-only × that clears the query, sitting
                 inside the input row — a field affordance, not a CTA. */
              style={{
                padding: '2px 4px',
                border: 'none',
                background: 'transparent',
                color: 'var(--mol-color-text-secondary, #888)',
                cursor: 'pointer',
                fontSize: 14,
                lineHeight: 1,
              }}
            >
              ×
            </button>
          )}
        </div>

        {/* Replace input */}
        {!readOnly && showReplace && (
          <div style={{ display: 'flex', gap: 4, alignItems: 'center', marginTop: 4 }}>
            {/* Spacer to align with search input (same width as toggle arrow) */}
            <div style={{ width: replaceToggleWidth, flexShrink: 0 }} />
            <input
              type="text"
              value={replacement}
              onChange={(e) => {
                setReplacement(e.target.value)
                setConfirmAll(false)
              }}
              placeholder={t('ide.search.replacePlaceholder', undefined, {
                defaultValue: 'Replace',
              })}
              style={{
                flex: 1,
                padding: '4px 6px',
                fontSize: inputFontSize,
                border: '1px solid var(--color-border, #333)',
                borderRadius: 3,
                background: isLight ? '#fff' : 'rgba(255,255,255,0.06)',
                color: 'var(--mol-color-text, currentColor)',
                outline: 'none',
                minWidth: 0,
              }}
            />
            <ActionButton
              onClick={handleReplaceAll}
              title={
                confirmAll
                  ? t('ide.search.confirmReplaceAll', undefined, {
                      defaultValue: 'Click again to confirm',
                    })
                  : t('ide.search.replaceAll', undefined, { defaultValue: 'Replace All' })
              }
              molId="search-replace-all"
              // Amber while it waits for the second click — the same warning
              // semantic the confirmation strip below it already uses.
              color={confirmAll ? 'warning' : 'primary'}
              disabled={!query.trim() || replacing}
            >
              {replacing
                ? '…'
                : confirmAll
                  ? t('ide.search.confirm', undefined, { defaultValue: 'Confirm' })
                  : t('ide.search.replaceAllShort', undefined, { defaultValue: 'All' })}
            </ActionButton>
          </div>
        )}

        {/* Replace summary */}
        {!readOnly && showReplace && confirmAll && totalCount > 0 && (
          <div
            style={{
              marginTop: 4,
              // Aligns under the inputs: toggle-arrow width + the 4px row gap.
              marginLeft: replaceToggleWidth + 4,
              padding: '3px 6px',
              fontSize: 11,
              borderRadius: 3,
              background: isLight ? 'rgba(200,120,0,0.1)' : 'rgba(200,120,0,0.15)',
              color: isLight ? '#8a5000' : '#e0a030',
            }}
          >
            {t(
              'ide.search.replaceConfirmation',
              { count: totalCount, files: fileCount },
              { defaultValue: 'Replace {{count}} occurrences in {{files}} files?' },
            )}
          </div>
        )}

        {/* Toggle buttons */}
        <div style={{ display: 'flex', gap: 4, marginTop: 4, alignItems: 'center' }}>
          <ToggleButton
            active={caseSensitive}
            onClick={() => setCaseSensitive(!caseSensitive)}
            title={t('ide.search.caseSensitive', undefined, { defaultValue: 'Match Case' })}
            molId="search-toggle-case"
          >
            Aa
          </ToggleButton>
          <ToggleButton
            active={wholeWord}
            onClick={() => setWholeWord(!wholeWord)}
            title={t('ide.search.wholeWord', undefined, { defaultValue: 'Match Whole Word' })}
            molId="search-toggle-whole-word"
          >
            ab
          </ToggleButton>
          <ToggleButton
            active={useRegex}
            onClick={() => setUseRegex(!useRegex)}
            title={t('ide.search.regex', undefined, { defaultValue: 'Use Regular Expression' })}
            molId="search-toggle-regex"
          >
            .*
          </ToggleButton>
          <div style={{ flex: 1 }} />
          {/* The filters toggle is the fourth member of this strip, so it IS a
              ToggleButton — it was a hand-rolled copy that had drifted (no
              active border/text colour, its own `rgba(64,112,224,0.2)`). */}
          <ToggleButton
            active={showFilters}
            onClick={() => setShowFilters(!showFilters)}
            title={t('ide.search.toggleFilters', undefined, { defaultValue: 'Toggle Filters' })}
            molId="search-toggle-filters"
          >
            ⋯
          </ToggleButton>
        </div>

        {/* Include/Exclude filters */}
        {showFilters && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 4, marginTop: 4 }}>
            <input
              type="text"
              value={includeGlob}
              onChange={(e) => setIncludeGlob(e.target.value)}
              placeholder={t('ide.search.includeFiles', undefined, {
                defaultValue: 'Files to include (e.g. *.ts)',
              })}
              style={{
                padding: '3px 6px',
                fontSize: filterFontSize,
                border: '1px solid var(--color-border, #333)',
                borderRadius: 3,
                background: isLight ? '#fff' : 'rgba(255,255,255,0.06)',
                color: 'var(--mol-color-text, currentColor)',
                outline: 'none',
              }}
            />
            <input
              type="text"
              value={excludeGlob}
              onChange={(e) => setExcludeGlob(e.target.value)}
              placeholder={t('ide.search.excludeFiles', undefined, {
                defaultValue: 'Files to exclude (e.g. *.min.js)',
              })}
              style={{
                padding: '3px 6px',
                fontSize: filterFontSize,
                border: '1px solid var(--color-border, #333)',
                borderRadius: 3,
                background: isLight ? '#fff' : 'rgba(255,255,255,0.06)',
                color: 'var(--mol-color-text, currentColor)',
                outline: 'none',
              }}
            />
            {/* Excluded directories (VS Code search.exclude) — the project-wide
                set the SERVER applies to every search surface (this panel AND
                the AI agent's search tools). Edited here, persisted by the host
                via onExcludedDirsChange; searches never send it per query. */}
            <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
              <label
                style={{ fontSize: 10, color: 'var(--mol-color-text-secondary, #888)' }}
                htmlFor="mol-search-excluded-dirs"
              >
                {t('ide.search.excludedDirs', undefined, {
                  defaultValue: 'Excluded folders (applies to all searches, including the agent)',
                })}
              </label>
              <input
                id="mol-search-excluded-dirs"
                type="text"
                data-mol-id="search-excluded-dirs"
                // The placeholder is an EXAMPLE of the input (directory names) —
                // the same in every language, never a sentence to translate.
                translate="no"
                value={excludedDirsDraft}
                // Read-only viewers can see the set but not edit it — their edits
                // would never persist (the host omits onExcludedDirsChange).
                readOnly={readOnly === true}
                onChange={(e) => setExcludedDirsDraft(e.target.value)}
                onBlur={commitExcludedDirs}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') commitExcludedDirs()
                }}
                placeholder="node_modules, .git, dist"
                style={{
                  padding: '3px 6px',
                  fontSize: filterFontSize,
                  border: '1px solid var(--color-border, #333)',
                  borderRadius: 3,
                  background: isLight ? '#fff' : 'rgba(255,255,255,0.06)',
                  color: 'var(--mol-color-text, currentColor)',
                  outline: 'none',
                }}
              />
            </div>
          </div>
        )}
      </div>

      {/* The failed request, in place of (search) or above (replace) the results summary */}
      {failure && !loading && (
        <div
          data-mol-id="search-error"
          role="alert"
          className={cm.textError}
          style={{ padding: '2px 8px 4px 8px', fontSize: 11 }}
        >
          {failure === 'search'
            ? t('ide.search.searchFailed', undefined, { defaultValue: 'Search failed.' })
            : t('ide.search.replaceFailed', undefined, {
                defaultValue: 'Replace failed. The results show what the files contain now.',
              })}
        </div>
      )}

      {/* Results summary */}
      {searched && !loading && failure !== 'search' && (
        <div
          style={{
            padding: '2px 8px 4px 8px',
            fontSize: 11,
            color: 'var(--mol-color-text-secondary, #888)',
          }}
        >
          {totalCount > 0
            ? truncated
              ? t(
                  'ide.search.resultsTruncated',
                  { count: totalCount, files: fileCount },
                  { defaultValue: '{{count}} results in {{files}} files (truncated)' },
                )
              : t(
                  'ide.search.results',
                  { count: totalCount, files: fileCount },
                  { defaultValue: '{{count}} results in {{files}} files' },
                )
            : t('ide.search.noResults', undefined, { defaultValue: 'No results found' })}
        </div>
      )}

      {loading && (
        <div
          style={{
            padding: '2px 8px',
            fontSize: 11,
            color: 'var(--mol-color-text-secondary, #888)',
          }}
        >
          {t('ide.search.searching', undefined, { defaultValue: 'Searching…' })}
        </div>
      )}

      {/* Results list */}
      <div style={{ flex: 1, overflow: 'auto', minHeight: 0 }}>
        {results.map((result) => (
          <FileResultGroup
            key={result.file}
            result={result}
            onResultClick={onResultClick}
            onReplaceInFile={handleReplaceInFile}
            isLight={isLight}
            showReplace={showReplace}
          />
        ))}
      </div>
      {children}
    </div>
  )
}

SearchPanel.displayName = 'SearchPanel'
