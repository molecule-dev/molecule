import type { JSX, ReactNode } from 'react'

import { useTranslation } from '@molecule/app-react'
import { slot } from '@molecule/app-react/render'
import type { SpacingScale } from '@molecule/app-ui'
import { Text } from '@molecule/app-ui-react/elements'

import { LegalPageLayout } from './LegalPageLayout.js'

/** Props for {@link PrivacyPage}. */
export interface PrivacyPageProps {
  /** i18n key for the page heading. Defaults to `privacy.title`. */
  titleKey?: string
  /** Default for the heading when the key is missing. Defaults to `"Privacy"`. */
  titleDefault?: string
  /** i18n key for the single-paragraph intro (ignored when `children` is passed). */
  introKey?: string
  /** Default intro body when the key is missing. */
  introDefault?: string
  /** Optional override body — use when the page has real content. */
  children?: ReactNode
  /** Stack gap between body children. */
  stackGap?: SpacingScale
  /** Extra classes merged onto the root `<main>` element. */
  className?: string
}

/**
 * Default Privacy-policy page scaffold.
 *
 * With no props, renders the canonical boilerplate Privacy page.
 * Pass `children` to render real content.
 * @param props - Component props (see {@link PrivacyPageProps}).
 */
export function PrivacyPage({
  titleKey = 'privacy.title',
  titleDefault = 'Privacy',
  introKey = 'privacy.intro',
  introDefault = 'This is the Privacy page. Replace this placeholder with real content.',
  children: childrenProp,
  stackGap,
  className,
}: PrivacyPageProps): JSX.Element {
  const children = slot(childrenProp)
  const { t } = useTranslation()
  return (
    <LegalPageLayout
      dataMolId="page-privacy"
      title={t(titleKey, {}, { defaultValue: titleDefault })}
      stackGap={stackGap}
      className={className}
    >
      {children ?? <Text as="p">{t(introKey, {}, { defaultValue: introDefault })}</Text>}
    </LegalPageLayout>
  )
}
