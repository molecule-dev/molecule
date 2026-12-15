import type { JSX, ReactNode } from 'react'

import type { UserProfile } from '@molecule/app-auth'
import { useAuth, useTranslation } from '@molecule/app-react'
import { getClassMap } from '@molecule/app-ui'
import { Box, Text } from '@molecule/app-ui-react/elements'

/** Props for {@link Home}. */
export interface HomeProps {
  /** Extra classes merged onto the root container. */
  className?: string
  /** Optional custom content rendered below the greeting headline. */
  children?: ReactNode
}

/**
 * Authenticated home page — a personalized greeting headline.
 *
 * Renders a single H2 of the form:
 *   `{home.greeting}{user.name || user.email || home.world}!`
 *
 * `home.greeting` and `home.world` both come from the universal
 * common-locale bond (`@molecule/app-locales-common`), so the page is
 * fully translated out of the box. Apps can override `home.greeting`
 * per-app (e.g. note-taking's "Hello, {{name}}.") simply by including
 * the key in their own locale `ui.ts`.
 * @param props - Component props (see {@link HomeProps}).
 */
export function Home({ className, children }: HomeProps = {}): JSX.Element {
  const cm = getClassMap()
  const { t } = useTranslation()
  const { user } = useAuth<UserProfile>()

  // Concatenated into one expression so JSX doesn't insert whitespace
  // between greeting and name — keeps the rendered output identical to
  // the byte-identical fleet original (`Hello, World!`, not `Hello,  World!`).
  const headline = `${t('home.greeting')}${user?.name || user?.email || t('home.world')}!`

  return (
    <Box as="div" className={cm.cn(cm.textCenter, cm.sp('py', 12), className)}>
      <Text as="h2" className={cm.cn(cm.textSize('3xl'), cm.fontWeight('bold'))}>
        {headline}
      </Text>
      {children}
    </Box>
  )
}
