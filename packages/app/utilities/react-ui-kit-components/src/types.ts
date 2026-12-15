/** React content accepted by the shared kit components. */
import type { ReactNode } from 'react'

import type { AccordionProps, AvatarProps, TableProps, TabsProps } from '@molecule/app-ui'

/** Accordion items followed by optional React content. */
export interface ReactAccordionProps<T = string> extends AccordionProps<T> {
  children?: ReactNode
}

/** Avatar image or fallback with optional React content. */
export interface ReactAvatarProps extends AvatarProps {
  children?: ReactNode
}

/** Data table with optional content below the table. */
export interface ReactTableProps<T> extends TableProps<T> {
  children?: ReactNode
}

/** Tabs with optional content below their active panel. */
export interface ReactTabsProps<T = string> extends TabsProps<T> {
  children?: ReactNode
}
