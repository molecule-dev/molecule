import type { JSX, ReactNode } from 'react'

import { useTranslation } from '@molecule/app-react'
import { slot } from '@molecule/app-react/render'
import { getClassMap, type KitMouseEvent } from '@molecule/app-ui'
import { Box, Image, Pressable, Text } from '@molecule/app-ui-react/elements'

import { FileIcon, type FileKind } from './FileIcon.js'
import { relativeBucket, type SizeParts, sizeParts } from './format.js'

/**
 * Minimal description of a file shown in a `<FileCard>`. Apps map their own
 * domain types onto this shape — there is no required mime field; pass
 * `kind` instead so the icon matches even when only a filename is known.
 */
export interface FileSummary {
  /** Stable identifier for the file (parent React key + `data-mol-id` suffix). */
  id: string
  /** Display name (filename including extension). */
  name: string
  /** Size in bytes. Pass `0` for folders or unknown. */
  size: number
  /** File kind — drives the icon and the "kind" aria token. */
  kind: FileKind
  /** Last-modified timestamp (ISO string, ms epoch, or `Date`). Optional. */
  modifiedAt?: string | number | Date
  /** Optional thumbnail URL. When set, replaces the icon in `'grid'` layout. */
  thumbnail?: string
}

/** Props for `<FileCard>`. */
export interface FileCardProps {
  /** The file to render. */
  file: FileSummary
  /** Selected highlight state. */
  selected?: boolean
  /**
   * Handler fired when the card body is activated: a click anywhere on it, or
   * Enter / Space on its select button (a transparent button covering the card,
   * with `aria-pressed` for `selected`). Not fired for the actions slot, which
   * sits above that button.
   */
  onClick?: (file: FileSummary, event: KitMouseEvent) => void
  /** Context-menu (right-click) handler. */
  onContextMenu?: (file: FileSummary, event: KitMouseEvent) => void
  /** Layout — `'grid'` (default) is a square tile, `'row'` is a horizontal list line. */
  layout?: 'grid' | 'row'
  /** Optional trailing action slot (button row, kebab menu). Clicks here do not fire `onClick`. */
  actions?: ReactNode
  /** Reference "now" for relative-time formatting. Useful for testing/snapshots. */
  now?: Date
  /** Extra classes merged onto the root element. */
  className?: string
  /** Override the root `data-mol-id` (defaults to `file-card-${file.id}`). */
  dataMolId?: string
  /** Optional custom content rendered inside the file card root. */
  children?: ReactNode
}

/** The translation function shape we use here — matches `useTranslation().t`. */
type TFn = (
  key: string,
  values?: Record<string, string | number | boolean | Date>,
  options?: { defaultValue?: string },
) => string

/**
 * Resolve the relative-time text for a file via `t()`. Keeps the JSX clean
 * and centralizes the bucket → key mapping.
 *
 * @param at - Modified-at timestamp.
 * @param t - The `useTranslation()` `t` function.
 * @param now - Reference "now".
 * @returns The localized relative-time string.
 */
function relativeText(at: string | number | Date, t: TFn, now: Date | undefined): string {
  const bucket = relativeBucket(at, now)
  switch (bucket.kind) {
    case 'just-now':
      return t('file-card.modified.just-now', {}, { defaultValue: 'just now' })
    case 'minutes':
      return t(
        bucket.n === 1 ? 'file-card.modified.minute-one' : 'file-card.modified.minute-other',
        { count: bucket.n },
        { defaultValue: bucket.n === 1 ? '1 min ago' : `${bucket.n} min ago` },
      )
    case 'hours':
      return t(
        bucket.n === 1 ? 'file-card.modified.hour-one' : 'file-card.modified.hour-other',
        { count: bucket.n },
        { defaultValue: bucket.n === 1 ? '1 hr ago' : `${bucket.n} hr ago` },
      )
    case 'days':
      return t(
        bucket.n === 1 ? 'file-card.modified.day-one' : 'file-card.modified.day-other',
        { count: bucket.n },
        { defaultValue: bucket.n === 1 ? 'yesterday' : `${bucket.n} days ago` },
      )
    case 'weeks':
      return t(
        bucket.n === 1 ? 'file-card.modified.week-one' : 'file-card.modified.week-other',
        { count: bucket.n },
        { defaultValue: bucket.n === 1 ? '1 wk ago' : `${bucket.n} wk ago` },
      )
    case 'months':
      return t(
        bucket.n === 1 ? 'file-card.modified.month-one' : 'file-card.modified.month-other',
        { count: bucket.n },
        { defaultValue: bucket.n === 1 ? '1 mo ago' : `${bucket.n} mo ago` },
      )
    case 'absolute':
      return bucket.iso
  }
}

/**
 * Resolve the human-readable kind label via `t()`. One literal key per
 * `FileKind` so the i18n gate can verify every key exists in the locale
 * bond (a runtime-built `` `file-card.kind.${kind}` `` cannot be checked).
 *
 * @param kind - File kind.
 * @param t - The `useTranslation()` `t` function.
 * @returns The localized kind label.
 */
function kindText(kind: FileKind, t: TFn): string {
  switch (kind) {
    case 'image':
      return t('file-card.kind.image', {}, { defaultValue: 'Image file' })
    case 'video':
      return t('file-card.kind.video', {}, { defaultValue: 'Video file' })
    case 'audio':
      return t('file-card.kind.audio', {}, { defaultValue: 'Audio file' })
    case 'document':
      return t('file-card.kind.document', {}, { defaultValue: 'Document' })
    case 'archive':
      return t('file-card.kind.archive', {}, { defaultValue: 'Archive' })
    case 'code':
      return t('file-card.kind.code', {}, { defaultValue: 'Code file' })
    case 'folder':
      return t('file-card.kind.folder', {}, { defaultValue: 'Folder' })
    case 'other':
      return t('file-card.kind.other', {}, { defaultValue: 'File' })
  }
}

/**
 * Resolve the size's unit word via `t()`, with the number {@link sizeParts}
 * already displayed: one literal key per `SizeUnit` — the same pattern as
 * {@link kindText} — so the i18n gate can verify every key exists in the
 * locale bond, and the `{{n}}` placeholder lets a translation move the number
 * or rename the token (French octets, Russian КБ).
 *
 * @param size - The size's displayed number and unit (`sizeParts(file.size)`).
 * @param t - The `useTranslation()` `t` function.
 * @returns The localized size text.
 */
function sizeUnitText(size: SizeParts, t: TFn): string {
  switch (size.unit) {
    case 'B':
      return t('file-card.size.b', { n: size.n }, { defaultValue: '{{n}} B' })
    case 'KB':
      return t('file-card.size.kb', { n: size.n }, { defaultValue: '{{n}} KB' })
    case 'MB':
      return t('file-card.size.mb', { n: size.n }, { defaultValue: '{{n}} MB' })
    case 'GB':
      return t('file-card.size.gb', { n: size.n }, { defaultValue: '{{n}} GB' })
    case 'TB':
      return t('file-card.size.tb', { n: size.n }, { defaultValue: '{{n}} TB' })
    case 'PB':
      return t('file-card.size.pb', { n: size.n }, { defaultValue: '{{n}} PB' })
  }
}

/**
 * File representation card — icon (or thumbnail), filename, formatted size,
 * relative modified date, and optional trailing actions slot. Used by
 * cloud-file-manager grids/lists, social-media + email-client attachment
 * previews, and document-collaboration sidebars.
 *
 * Two layouts:
 * - `'grid'` (default) — square tile with the icon/thumbnail stacked above
 *   the metadata. Suitable for finder-style grids and attachment galleries.
 * - `'row'` — horizontal line item with the icon on the left, metadata in
 *   the middle, and the actions slot on the right. Suitable for list views
 *   and chat/email attachment rows.
 *
 * All styling routes through `getClassMap()`. All user-visible text routes
 * through `t()` so the card translates via the companion
 * `@molecule/app-locales-file-card` locale bond.
 *
 * @param props - Component props.
 * @param props.file - File summary to render.
 * @param props.selected - Selected highlight state.
 * @param props.onClick - Body click handler (mouse click or Enter/Space).
 * @param props.onContextMenu - Right-click handler.
 * @param props.layout - `'grid'` (default) or `'row'`.
 * @param props.actions - Trailing action slot (button row, kebab menu).
 * @param props.now - Reference "now" for relative-time formatting.
 * @param props.className - Extra root classes.
 * @param props.dataMolId - Override the root `data-mol-id`.
 * @param props.children - Optional custom content rendered inside the file card.
 * @returns The file card element.
 */
export function FileCard({
  file,
  selected,
  onClick,
  onContextMenu,
  layout = 'grid',
  actions: actionsProp,
  now,
  className,
  dataMolId,
  children,
}: FileCardProps): JSX.Element {
  const actions = slot(actionsProp)
  const cm = getClassMap()
  const { t } = useTranslation()

  const kindLabel = kindText(file.kind, t)
  const size = file.kind === 'folder' ? undefined : sizeParts(file.size)
  const sizeText = size ? sizeUnitText(size, t) : ''
  const sizeLabel = sizeText
    ? t('file-card.aria.size', { size: sizeText }, { defaultValue: 'Size {{size}}' })
    : ''
  const modifiedText = file.modifiedAt ? relativeText(file.modifiedAt, t, now) : ''
  const modifiedLabel = modifiedText
    ? t('file-card.aria.modified', { when: modifiedText }, { defaultValue: 'Modified {{when}}' })
    : ''
  const ariaLabel = t(
    'file-card.aria.root',
    { name: file.name, kind: kindLabel },
    { defaultValue: '{{name}}, {{kind}}' },
  )

  const rootMolId = dataMolId ?? `file-card-${file.id}`

  /**
   * Forward a body activation (a click on the select button, or Enter / Space
   * on it) to the consumer.
   *
   * @param event - Activation event.
   */
  const handleClick = (event: KitMouseEvent): void => {
    onClick?.(file, event)
  }

  /**
   * Forward a context request to the consumer.
   *
   * @param event - Activation event.
   */
  const handleContextMenu = (event: KitMouseEvent): void => {
    if (onContextMenu) onContextMenu(file, event)
  }

  // The card's select control: a transparent native button covering the card
  // (Enter / Space activate it natively), above the content and below the
  // actions slot. A sibling of the actions, not their wrapper, so the action
  // buttons stay reachable controls (a button's children are presentational).
  const selectButton = onClick ? (
    <Pressable
      as="button"
      type="button"
      aria-label={ariaLabel}
      aria-pressed={Boolean(selected)}
      data-mol-id="file-card-select"
      onClick={handleClick}
      /* mol-bespoke-button: the whole card is the hit area, not a CTA — an
         empty, transparent button over the card; the inline background/
         border/padding are native resets. */
      className={cm.cn(cm.position('absolute'), cm.inset0, cm.cursorPointer)}
      webStyle={{ background: 'transparent', border: 'none', padding: 0 }}
    />
  ) : null

  if (layout === 'row') {
    return (
      <Box
        as="div"
        role="group"
        aria-label={ariaLabel}
        data-mol-id={rootMolId}
        data-selected={selected ? 'true' : undefined}
        className={cm.cn(
          cm.flex({ align: 'center', gap: 'md' }),
          cm.sp('p', 2),
          onClick ? cm.position('relative') : undefined,
          className,
        )}
        onContextMenu={onContextMenu ? handleContextMenu : undefined}
      >
        <Box as="div" className={cm.cn(cm.shrink0)} data-mol-id="file-card-icon">
          {file.thumbnail ? (
            <Image
              src={file.thumbnail}
              alt=""
              webStyle={{ width: 40, height: 40, objectFit: 'cover', borderRadius: 4 }}
            />
          ) : (
            <FileIcon kind={file.kind} size={28} />
          )}
        </Box>
        <Box as="div" className={cm.cn(cm.stack(0 as const))} webStyle={{ flex: 1, minWidth: 0 }}>
          <Box
            as="div"
            className={cm.cn(cm.textSize('sm'), cm.fontWeight('semibold'))}
            data-mol-id="file-card-name"
            webStyle={{
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
            }}
          >
            {file.name}
          </Box>
          {(sizeText || modifiedText) && (
            <Box
              as="div"
              className={cm.cn(cm.flex({ align: 'center', gap: 'sm' }), cm.textSize('xs'))}
              data-mol-id="file-card-meta"
            >
              {sizeText && (
                <Text as="span" aria-label={sizeLabel} data-mol-id="file-card-size">
                  {sizeText}
                </Text>
              )}
              {sizeText && modifiedText && (
                <Text as="span" aria-hidden="true">
                  ·
                </Text>
              )}
              {modifiedText && (
                <Text as="span" aria-label={modifiedLabel} data-mol-id="file-card-modified">
                  {modifiedText}
                </Text>
              )}
            </Box>
          )}
        </Box>
        {selectButton}
        {actions && (
          <Box
            as="div"
            className={cm.cn(cm.shrink0, cm.position('relative'))}
            data-mol-id="file-card-actions"
          >
            {actions}
          </Box>
        )}
        {children}
      </Box>
    )
  }

  // Grid layout (default).
  return (
    <Box
      as="div"
      role="group"
      aria-label={ariaLabel}
      data-mol-id={rootMolId}
      data-selected={selected ? 'true' : undefined}
      className={cm.cn(
        cm.stack(1 as const),
        cm.sp('p', 3),
        onClick ? cm.position('relative') : undefined,
        className,
      )}
      onContextMenu={onContextMenu ? handleContextMenu : undefined}
    >
      <Box
        as="div"
        className={cm.cn(cm.flex({ align: 'center', justify: 'center' }))}
        data-mol-id="file-card-icon"
        webStyle={{ aspectRatio: '1 / 1', width: '100%' }}
      >
        {file.thumbnail ? (
          <Image
            src={file.thumbnail}
            alt=""
            webStyle={{
              width: '100%',
              height: '100%',
              objectFit: 'cover',
              borderRadius: 4,
            }}
          />
        ) : (
          <FileIcon kind={file.kind} size={48} />
        )}
      </Box>
      <Box
        as="div"
        className={cm.cn(cm.textSize('sm'), cm.fontWeight('semibold'))}
        data-mol-id="file-card-name"
        webStyle={{
          overflow: 'hidden',
          textOverflow: 'ellipsis',
          whiteSpace: 'nowrap',
        }}
      >
        {file.name}
      </Box>
      {(sizeText || modifiedText) && (
        <Box
          as="div"
          className={cm.cn(cm.flex({ align: 'center', gap: 'sm' }), cm.textSize('xs'))}
          data-mol-id="file-card-meta"
        >
          {sizeText && (
            <Text as="span" aria-label={sizeLabel} data-mol-id="file-card-size">
              {sizeText}
            </Text>
          )}
          {sizeText && modifiedText && (
            <Text as="span" aria-hidden="true">
              ·
            </Text>
          )}
          {modifiedText && (
            <Text as="span" aria-label={modifiedLabel} data-mol-id="file-card-modified">
              {modifiedText}
            </Text>
          )}
        </Box>
      )}
      {selectButton}
      {actions && (
        <Box
          as="div"
          className={cm.cn(
            cm.flex({ align: 'center', justify: 'end', gap: 'sm' }),
            cm.position('relative'),
          )}
          data-mol-id="file-card-actions"
        >
          {actions}
        </Box>
      )}
      {children}
    </Box>
  )
}
