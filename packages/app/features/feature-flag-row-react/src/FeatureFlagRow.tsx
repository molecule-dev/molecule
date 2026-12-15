import type { JSX, ReactNode } from 'react'

import { useTranslation } from '@molecule/app-react'
import { getClassMap } from '@molecule/app-ui'
import { Switch } from '@molecule/app-ui-react'
import { Box, Text } from '@molecule/app-ui-react/elements'

/** Discriminant for the kind of feature flag (boolean, multivariate, percentage rollout, or string variant). */
export type FlagType = 'boolean' | 'multivariate' | 'percentage' | 'string'

/** Per-environment state for a feature flag, including enabled status and optional rollout percentage. */
export interface FeatureFlagEnvironment {
  /** Environment id (e.g. "production", "staging"). */
  id: string
  /** Display label. */
  label: ReactNode
  /** Enabled in this env. */
  enabled: boolean
  /** Rollout percentage 0-100. Optional — render when `type='percentage'`. */
  rolloutPct?: number
}

/** Complete definition of a feature flag including its key, display name, type, and per-environment configuration. */
export interface FeatureFlag {
  key: string
  name: ReactNode
  description?: ReactNode
  type: FlagType
  environments: FeatureFlagEnvironment[]
}

/** Props for {@link FeatureFlagRow}. */
export interface FeatureFlagRowProps {
  flag: FeatureFlag
  /** Called when an environment toggles. */
  onToggle: (flagKey: string, envId: string, next: boolean) => void
  /** Optional custom content rendered inside the row. */
  children?: ReactNode
  /** Extra classes. */
  className?: string
}

/**
 * The translation function `useTranslation()` hands back.
 */
type Translate = ReturnType<typeof useTranslation>['t']

/**
 * The translated type-badge label for each flag type: one literal
 * `t('flagType.<type>')` call per value of {@link FlagType}, so molecule's
 * i18n gate can see each key exist (a runtime-built key such as
 * `` t(`flagType.${type}`) `` is invisible to it). Every `flagType.*` key
 * ships in the `@molecule/app-locales-feature-flag-row` bond.
 *
 * @param type - The flag type.
 * @param t - The translation function from `useTranslation()`.
 * @returns The badge's label.
 */
function flagTypeLabel(type: FlagType, t: Translate): string {
  switch (type) {
    case 'boolean':
      return t('flagType.boolean', {}, { defaultValue: 'Boolean' })
    case 'multivariate':
      return t('flagType.multivariate', {}, { defaultValue: 'Multivariate' })
    case 'percentage':
      return t('flagType.percentage', {}, { defaultValue: 'Percentage' })
    case 'string':
      return t('flagType.string', {}, { defaultValue: 'String' })
  }
}

/**
 * Feature-flag list row with per-environment toggle + rollout-percentage
 * display. Use inside a grid or table to build a flags dashboard.
 * @param props - Component props (see {@link FeatureFlagRowProps}).
 */
export function FeatureFlagRow({
  flag,
  onToggle,
  children,
  className,
}: FeatureFlagRowProps): JSX.Element {
  const cm = getClassMap()
  const { t } = useTranslation()
  return (
    <Box
      as="div"
      className={cm.cn(
        cm.flex({ align: 'start', justify: 'between', gap: 'md' }),
        cm.sp('py', 2),
        className,
      )}
    >
      <Box as="div" className={cm.cn(cm.flex1, cm.stack(0 as const))}>
        <Box as="div" className={cm.flex({ align: 'center', gap: 'sm' })}>
          <Text as="span" className={cm.cn(cm.fontWeight('semibold'))}>
            {flag.name}
          </Text>
          <Text as="span" className={cm.cn(cm.textSize('xs'), cm.fontWeight('medium'))}>
            {flagTypeLabel(flag.type, t)}
          </Text>
        </Box>
        <Text as="span" className={cm.cn(cm.textSize('xs'))}>
          {flag.key}
        </Text>
        {flag.description && (
          <Text as="p" className={cm.textSize('sm')}>
            {flag.description}
          </Text>
        )}
      </Box>
      <Box as="div" className={cm.flex({ align: 'center', gap: 'md' })}>
        {flag.environments.map((env) => (
          <Box as="div" key={env.id} className={cm.cn(cm.stack(0 as const), cm.textCenter)}>
            <Text as="span" className={cm.cn(cm.textSize('xs'), cm.fontWeight('semibold'))}>
              {env.label}
            </Text>
            <Box as="div" className={cm.flex({ align: 'center', gap: 'xs' })}>
              <Switch
                checked={env.enabled}
                onChange={(e) => onToggle(flag.key, env.id, (e.target as HTMLInputElement).checked)}
                aria-label={t(
                  'featureFlagRow.aria.flagInEnvironment',
                  { flag: flag.key, environment: env.id },
                  { defaultValue: '{{flag}} in {{environment}}' },
                )}
              />
              {flag.type === 'percentage' && env.rolloutPct !== undefined && (
                <Text as="span" className={cm.textSize('xs')}>
                  {env.rolloutPct}%
                </Text>
              )}
            </Box>
          </Box>
        ))}
      </Box>
      {children}
    </Box>
  )
}
