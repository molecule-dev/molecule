/**
 * Code editor panel with tab bar and Monaco integration.
 *
 * @module
 */

import type { JSX } from 'react'
import { useEffect, useRef, useState } from 'react'
import { useCallback } from 'react'

import type { EditorConfig, FixWithAIRequest } from '@molecule/app-code-editor'
import { getLogger } from '@molecule/app-logger'
import { useEditor, useEditorProvider, useThemeMode, useTranslation } from '@molecule/app-react'
import { useEffectEvent } from '@molecule/app-react/render'
import { getClassMap } from '@molecule/app-ui'

import { useNarrowViewport } from '../hooks/useViewport.js'
import type { EditorPanelProps } from '../types.js'
import { TabBar } from './TabBar.js'

const logger = getLogger('editor-panel')

/**
 * Editor option overrides applied while the viewport is phone-width: no minimap
 * (it eats a third of a 390px pane), readable 14px type, wrap instead of
 * horizontal scrolling (touch pans the page, not the editor), no scroll past the
 * last line (vertical space is scarce), and no folding controls (a narrower
 * gutter — folding is a pointer-precision affordance anyway).
 */
const MOBILE_EDITOR_CONFIG: Partial<EditorConfig> = {
  fontSize: 14,
  wordWrap: true,
  minimap: false,
  scrollBeyondLastLine: false,
  folding: false,
}

/**
 * Restore values for the {@link MOBILE_EDITOR_CONFIG} keys when the viewport
 * widens and the provider cannot report its own config (`getConfig` is
 * optional). Matches the stock provider defaults, so a host that didn't
 * customize the editor gets its exact desktop behavior back.
 */
const DESKTOP_EDITOR_CONFIG_FALLBACK: Required<
  Pick<EditorConfig, 'fontSize' | 'wordWrap' | 'minimap' | 'scrollBeyondLastLine' | 'folding'>
> = {
  fontSize: 12,
  wordWrap: false,
  minimap: true,
  scrollBeyondLastLine: true,
  folding: true,
}

/** Inject the countdown keyframes once. */
let styleInjected = false
/** Injects CSS keyframes for the format countdown and toast animations. */
function injectCountdownStyle(): void {
  if (styleInjected) return
  styleInjected = true
  const style = document.createElement('style')
  style.textContent = `
    @keyframes mol-format-countdown {
      from { width: 0%; }
      to   { width: 100%; }
    }
    @keyframes mol-format-toast-grow {
      from { width: 0%; }
      to   { width: 100%; }
    }
  `
  document.head.appendChild(style)
}

/**
 * Code editor panel with tab bar and Monaco integration.
 * @param props - Component props.
 * @returns The rendered editor panel element.
 */
export function EditorPanel({
  children,
  className,
  readOnly,
  onActiveFileChange,
  onEditorReady,
  onTabsChange,
  fileStatuses,
  formattingFile,
  countdownFile,
  countdownKey,
  formatEstimate = 2000,
  onFixWithAI,
  onTabDoubleClick,
}: EditorPanelProps): JSX.Element {
  const cm = getClassMap()
  const { t } = useTranslation()
  const editorProvider = useEditorProvider()
  const themeMode = useThemeMode()
  const { tabs, activeFile, closeFile, setActiveTab, pinTab, mount, dispose } = useEditor()
  const containerRef = useRef<HTMLDivElement>(null)
  const mountedRef = useRef(false)
  // An Effect Event, so onEditorReady never needs to be in the mount effect's dep array
  const notifyEditorReady = useEffectEvent(() => onEditorReady?.())

  // Inject keyframes on first render
  useEffect(() => {
    injectCountdownStyle()
  }, [])

  // Sync Monaco editor theme with app theme mode — runs before mount too,
  // so the stored config has the correct theme when the editor is created.
  useEffect(() => {
    editorProvider.updateConfig({ theme: themeMode === 'light' ? 'vs' : 'vs-dark' })
  }, [themeMode, editorProvider])

  // Read-only mode (project viewers): same persisted-config channel as the theme
  // sync, so it applies whether it fires before or after the editor mounts.
  useEffect(() => {
    editorProvider.updateConfig({ readOnly: readOnly === true })
  }, [readOnly, editorProvider])

  // Mobile-tuned editor options on phone-width viewports. Like the theme sync
  // above, updateConfig persists into the provider's stored config, so this
  // works whether it fires before or after mount (no remount, no layout in a
  // zero-size container). A pure desktop session never enters either branch, so
  // desktop behavior is untouched; on narrow→wide the captured baseline (the
  // provider's own config when it can report it) is restored.
  const isNarrow = useNarrowViewport()
  const mobileBaselineRef = useRef<Partial<EditorConfig> | null>(null)
  useEffect(() => {
    if (isNarrow) {
      if (!mobileBaselineRef.current) {
        const current = editorProvider.getConfig?.()
        mobileBaselineRef.current = {
          fontSize: current?.fontSize ?? DESKTOP_EDITOR_CONFIG_FALLBACK.fontSize,
          wordWrap: current?.wordWrap ?? DESKTOP_EDITOR_CONFIG_FALLBACK.wordWrap,
          minimap: current?.minimap ?? DESKTOP_EDITOR_CONFIG_FALLBACK.minimap,
          scrollBeyondLastLine:
            current?.scrollBeyondLastLine ?? DESKTOP_EDITOR_CONFIG_FALLBACK.scrollBeyondLastLine,
          folding: current?.folding ?? DESKTOP_EDITOR_CONFIG_FALLBACK.folding,
        }
      }
      editorProvider.updateConfig(MOBILE_EDITOR_CONFIG)
    } else if (mobileBaselineRef.current) {
      editorProvider.updateConfig(mobileBaselineRef.current)
      mobileBaselineRef.current = null
    }
  }, [isNarrow, editorProvider])

  // Formatting toast: visible tracks whether the toast is in the DOM,
  // animatingIn controls the CSS transition state (false = slide down / fade out).
  // Both flip in render, from the committed `isFormatting` of the previous
  // render: showing/hiding the toast is a reset driven by that prop change, and
  // doing it here (React's documented "adjust state when a prop changes"
  // pattern) commits in the same render that mounts the toast, instead of one
  // extra render later from an effect. The effect below owns only the
  // transitions that need time: the enter animation's next-frame kick and the
  // exit's 300ms delay.
  const isFormatting = !!(formattingFile && formattingFile === activeFile)
  const [visible, setVisible] = useState(isFormatting)
  const [animatingIn, setAnimatingIn] = useState(false)
  const [prevIsFormatting, setPrevIsFormatting] = useState(isFormatting)
  const hideTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  if (prevIsFormatting !== isFormatting) {
    setPrevIsFormatting(isFormatting)
    // Both directions start from the hidden position: the enter animation below
    // animates it in, the exit animation slides the still-visible toast out.
    setAnimatingIn(false)
    if (isFormatting) setVisible(true)
  }
  // `visible` is read through an Effect Event: this effect must fire only when
  // the formatting state itself flips — the toast's own visibility change must
  // not re-run it (that would restart its exit timer).
  const isToastVisible = useEffectEvent(() => visible)

  useEffect(() => {
    if (isFormatting) {
      if (hideTimerRef.current) {
        clearTimeout(hideTimerRef.current)
        hideTimerRef.current = null
      }
      // Trigger enter animation on next frame so the transition fires
      requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          setAnimatingIn(true)
        })
      })
    } else if (isToastVisible()) {
      // Start the exit animation, then remove the toast from the DOM
      hideTimerRef.current = setTimeout(() => {
        setVisible(false)
        hideTimerRef.current = null
      }, 300)
    }
  }, [isFormatting])

  // Countdown progress bar visible for the active file
  const showCountdown = !!(countdownFile && countdownFile === activeFile)

  // Wire Fix with AI callback — subscribe to the editor provider's onFixWithAI
  const fixWithAI = useEffectEvent((request: FixWithAIRequest) => onFixWithAI?.(request))
  useEffect(() => {
    if (!editorProvider.onFixWithAI) return
    return editorProvider.onFixWithAI((request) => {
      fixWithAI(request)
    })
  }, [editorProvider])

  // Notify parent whenever the active file changes (tab switch, open, close)
  useEffect(() => {
    onActiveFileChange?.(activeFile)
  }, [activeFile, onActiveFileChange])

  // Notify parent whenever the tab list changes (file opened or closed)
  useEffect(() => {
    onTabsChange?.(tabs.map((t) => t.path))
  }, [tabs, onTabsChange])

  const handleTabSelect = useCallback(
    (path: string) => {
      setActiveTab(path)
      onActiveFileChange?.(path)
    },
    [setActiveTab, onActiveFileChange],
  )

  // Mount the editor when the container is ready
  useEffect(() => {
    const container = containerRef.current
    if (!container || mountedRef.current) return

    mountedRef.current = true
    const result = mount(container)

    // Handle both sync and async mount
    if (result && typeof (result as Promise<void>).then === 'function') {
      ;(result as Promise<void>)
        .then(() => {
          notifyEditorReady()
        })
        .catch((error) => {
          logger.error('editor-panel: mounting the code editor failed; panel stays empty', {
            error,
          })
          mountedRef.current = false
        })
    } else {
      notifyEditorReady()
    }

    return () => {
      mountedRef.current = false
      dispose()
    }
  }, [mount, dispose])

  return (
    <div
      className={cm.cn(
        cm.flex({ direction: 'col' }),
        cm.h('full'),
        cm.surface,
        cm.borderR,
        className,
      )}
    >
      {/* Tab bar */}
      <TabBar
        tabs={tabs}
        activeFile={activeFile}
        onSelect={handleTabSelect}
        onClose={closeFile}
        onDoubleClick={(path) => {
          if (onTabDoubleClick?.(path)) return
          pinTab(path)
        }}
        fileStatuses={fileStatuses}
      />

      {/* Editor container — hidden when no tabs to avoid showing a blank editor */}
      <div
        style={{
          flex: 1,
          minHeight: 0,
          position: 'relative',
          overflow: 'hidden',
          display: 'flex',
          flexDirection: 'column',
        }}
      >
        <div
          ref={containerRef}
          style={{
            width: '100%',
            height: '100%',
            overflow: 'hidden',
            visibility: tabs.length === 0 ? 'hidden' : 'visible',
          }}
        />

        {/* Countdown progress line — grows from left to right over 700ms (matches debounce) */}
        {showCountdown && (
          <div
            key={countdownKey}
            style={{
              position: 'absolute',
              bottom: 0,
              left: 0,
              height: 2,
              backgroundColor: 'var(--mol-color-primary, #4070e0)',
              zIndex: 1000,
              pointerEvents: 'none',
              animation: 'mol-format-countdown 700ms linear forwards',
            }}
          />
        )}

        {/* Formatting toast */}
        {visible && (
          <div
            style={{
              position: 'absolute',
              bottom: 12,
              right: 16,
              padding: '6px 12px',
              fontSize: 13,
              lineHeight: '22px',
              backgroundColor: 'var(--color-surface, #151515)',
              color: 'inherit',
              border: '1px solid rgba(128, 128, 128, 0.15)',
              borderRadius: 3,
              overflow: 'hidden',
              backdropFilter: 'blur(8px)',
              boxShadow: '0 2px 8px rgba(0, 0, 0, 0.3)',
              zIndex: 1000,
              pointerEvents: 'none',
              transform: animatingIn ? 'translateY(0)' : 'translateY(8px)',
              opacity: animatingIn ? 1 : 0,
              transition: 'transform 200ms ease-out, opacity 200ms ease-out',
            }}
          >
            {t('ide.formatting', undefined, { defaultValue: 'Formatting…' })}
            <div
              style={{
                position: 'absolute',
                bottom: 0,
                left: 0,
                height: 2,
                backgroundColor: 'var(--mol-color-primary, #4070e0)',
                animation: `mol-format-toast-grow ${formatEstimate}ms linear forwards`,
              }}
            />
          </div>
        )}
      </div>
      {children}
    </div>
  )
}

EditorPanel.displayName = 'EditorPanel'
