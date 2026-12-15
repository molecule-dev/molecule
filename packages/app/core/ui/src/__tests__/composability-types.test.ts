import { describe, expectTypeOf, it } from 'vitest'

import type {
  AccordionProps,
  AvatarProps,
  DropdownProps,
  EmptyStateProps,
  PageHeaderProps,
  TableProps,
  TabsProps,
} from '../index.js'

describe('@molecule/app-ui composability types', () => {
  it('accepts custom children alongside data or in place of preset content', () => {
    type Content = { children: string; className: string }
    expectTypeOf<Content>().toExtend<
      AccordionProps & AvatarProps & EmptyStateProps & PageHeaderProps
    >()
    expectTypeOf<Content & { trigger: string }>().toExtend<DropdownProps>()
    expectTypeOf<Content & { items: [] }>().toExtend<TabsProps>()
    expectTypeOf<Content & { columns: []; data: [] }>().toExtend<TableProps<{ id: number }>>()
  })
})
