/**
 * Command Palette (Cmd+Shift+P) — searchable command list overlay.
 *
 * @module
 */

import type { JSX } from 'react'
import { useMemo } from 'react'

import { useTranslation } from '@molecule/app-react'

import type { CommandPaletteProps } from '../types.js'
import type { QuickPickerItem } from '../types.js'
import { QuickPicker } from './QuickPicker.js'

/**
 * Command Palette overlay.
 *
 * @param props - Component props.
 * @returns The command palette element.
 */
export function CommandPalette({
  children,
  className,
  commands,
  onDismiss,
}: CommandPaletteProps): JSX.Element {
  const { t } = useTranslation()
  const items: QuickPickerItem[] = useMemo(
    () =>
      commands.map((cmd) => ({
        id: cmd.id,
        label: cmd.category ? `${cmd.category}: ${cmd.label}` : cmd.label,
        detail: cmd.shortcut,
      })),
    [commands],
  )

  const commandMap = useMemo(() => {
    const map = new Map<string, () => void>()
    for (const cmd of commands) {
      map.set(cmd.id, cmd.execute)
    }
    return map
  }, [commands])

  return (
    <QuickPicker
      className={className}
      items={items}
      placeholder={t('ide.commandPalette.placeholder', undefined, {
        defaultValue: 'Type a command…',
      })}
      onSelect={(item) => {
        const handler = commandMap.get(item.id)
        handler?.()
        onDismiss()
      }}
      onDismiss={onDismiss}
    >
      {children}
    </QuickPicker>
  )
}

CommandPalette.displayName = 'CommandPalette'
