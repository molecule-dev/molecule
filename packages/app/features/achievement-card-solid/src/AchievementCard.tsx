import { type Component, Show } from 'solid-js'

import { PresentWhileNode, ResolveNode, useTranslation } from '@molecule/app-solid'
import { getClassMap } from '@molecule/app-ui'
import { Card } from '@molecule/app-ui-solid'

import type {
  AchievementCardBodyProps,
  AchievementCardDescriptionProps,
  AchievementCardHeaderProps,
  AchievementCardIconProps,
  AchievementCardProps,
  AchievementCardStatusProps,
  AchievementCardTierProps,
  AchievementCardTitleProps,
} from './types.js'

/**
 * Icon / illustration container for a composed {@link AchievementCard}.
 *
 * @param props - Component props (see {@link AchievementCardIconProps}).
 * @returns The rendered icon container.
 */
export const AchievementCardIcon: Component<AchievementCardIconProps> = (props) => {
  const cm = getClassMap()
  return (
    <div
      class={cm.cn(cm.shrink0, props.className)}
      style={{ 'font-size': '36px' }}
      data-mol-id={props.dataMolId}
    >
      {props.children}
    </div>
  )
}

/**
 * Content column for a composed {@link AchievementCard}.
 *
 * @param props - Component props (see {@link AchievementCardBodyProps}).
 * @returns The rendered body column.
 */
export const AchievementCardBody: Component<AchievementCardBodyProps> = (props) => {
  const cm = getClassMap()
  return (
    <div class={cm.cn(cm.flex1, cm.stack(1), props.className)} data-mol-id={props.dataMolId}>
      {props.children}
    </div>
  )
}

/**
 * Header row holding the title and tier in a composed {@link AchievementCard}.
 *
 * @param props - Component props (see {@link AchievementCardHeaderProps}).
 * @returns The rendered header row.
 */
export const AchievementCardHeader: Component<AchievementCardHeaderProps> = (props) => {
  const cm = getClassMap()
  return (
    <header
      class={cm.cn(cm.flex({ align: 'baseline', gap: 'sm' }), props.className)}
      data-mol-id={props.dataMolId}
    >
      {props.children}
    </header>
  )
}

/**
 * Title heading (`<h3>`) for a composed {@link AchievementCard}.
 *
 * @param props - Component props (see {@link AchievementCardTitleProps}).
 * @returns The rendered title.
 */
export const AchievementCardTitle: Component<AchievementCardTitleProps> = (props) => {
  const cm = getClassMap()
  return (
    <h3
      class={cm.cn(cm.textSize('base'), cm.fontWeight('bold'), props.className)}
      data-mol-id={props.dataMolId}
    >
      {props.children}
    </h3>
  )
}

/**
 * Tier / rarity label for a composed {@link AchievementCard}.
 *
 * @param props - Component props (see {@link AchievementCardTierProps}).
 * @returns The rendered tier label.
 */
export const AchievementCardTier: Component<AchievementCardTierProps> = (props) => {
  const cm = getClassMap()
  return (
    <span
      class={cm.cn(cm.textSize('xs'), cm.fontWeight('semibold'), props.className)}
      data-mol-id={props.dataMolId}
    >
      {props.children}
    </span>
  )
}

/**
 * Description paragraph for a composed {@link AchievementCard}.
 *
 * @param props - Component props (see {@link AchievementCardDescriptionProps}).
 * @returns The rendered description.
 */
export const AchievementCardDescription: Component<AchievementCardDescriptionProps> = (props) => {
  const cm = getClassMap()
  return (
    <p class={cm.cn(cm.textSize('sm'), props.className)} data-mol-id={props.dataMolId}>
      {props.children}
    </p>
  )
}

/**
 * Status / earned-at line for a composed {@link AchievementCard}.
 *
 * @param props - Component props (see {@link AchievementCardStatusProps}).
 * @returns The rendered status line.
 */
export const AchievementCardStatus: Component<AchievementCardStatusProps> = (props) => {
  const cm = getClassMap()
  return (
    <span class={cm.cn(cm.textSize('xs'), props.className)} data-mol-id={props.dataMolId}>
      {props.children}
    </span>
  )
}

/**
 * Badge / achievement unlock card — icon + name + description + earned state.
 * Locked achievements render greyed-out. Compose freely with `children` and the
 * `AchievementCard*` sub-components, or pass legacy props.
 *
 * This is the Solid counterpart of `@molecule/app-achievement-card-react`: the
 * same props (React names), the same ClassMap tokens and the same DOM for the
 * same input.
 *
 * @param props - Component props (see {@link AchievementCardProps}).
 * @returns The rendered achievement card.
 */
export const AchievementCard: Component<AchievementCardProps> = (props) => {
  const { t } = useTranslation()
  const cm = getClassMap()

  const earnedText = (): string =>
    props.earnedLabel ?? t('achievementCard.earned', undefined, { defaultValue: 'Earned' })
  const lockedText = (): string =>
    props.lockedLabel ?? t('achievementCard.locked', undefined, { defaultValue: 'Locked' })
  const progressWidth = (): string | undefined =>
    props.progress
      ? `${Math.min(100, (props.progress.value / props.progress.max) * 100)}%`
      : undefined

  return (
    <Card
      className={props.className}
      style={props.earned ? undefined : { opacity: 0.5, filter: 'grayscale(0.6)' }}
    >
      <ResolveNode node={props.icon}>
        {(icon, hasIcon) => (
          <ResolveNode node={props.name}>
            {(name, hasName) => (
              <ResolveNode node={props.tier}>
                {(tier, hasTier) => (
                  <ResolveNode node={props.description}>
                    {(description, hasDescription) => (
                      <Show
                        when={
                          hasIcon() ||
                          hasName() ||
                          hasTier() ||
                          hasDescription() ||
                          props.progress !== undefined ||
                          props.earnedLabel !== undefined ||
                          props.lockedLabel !== undefined ||
                          props.earnedAt !== undefined
                        }
                      >
                        <div class={cm.flex({ align: 'start', gap: 'md' })}>
                          <div class={cm.shrink0} style={{ 'font-size': '36px' }}>
                            {icon()}
                          </div>
                          <div class={cm.cn(cm.flex1, cm.stack(1))}>
                            <header class={cm.flex({ align: 'baseline', gap: 'sm' })}>
                              <h3 class={cm.cn(cm.textSize('base'), cm.fontWeight('bold'))}>
                                {name()}
                              </h3>
                              <Show when={hasTier()}>
                                <span class={cm.cn(cm.textSize('xs'), cm.fontWeight('semibold'))}>
                                  {tier()}
                                </span>
                              </Show>
                            </header>
                            <Show when={hasDescription()}>
                              <p class={cm.textSize('sm')}>{description()}</p>
                            </Show>
                            {props.earned ? (
                              <PresentWhileNode node={props.earnedAt}>
                                {(earnedAt) => (
                                  <span class={cm.textSize('xs')}>
                                    {earnedText()} {earnedAt()}
                                  </span>
                                )}
                              </PresentWhileNode>
                            ) : props.progress ? (
                              <div class={cm.cn(cm.progress(), cm.progressHeight('sm'))}>
                                <div
                                  class={cm.cn(cm.progressBar(), cm.progressColor('primary'))}
                                  style={{ width: progressWidth() }}
                                />
                              </div>
                            ) : (
                              <span class={cm.cn(cm.textSize('xs'), cm.fontWeight('semibold'))}>
                                {lockedText()}
                              </span>
                            )}
                          </div>
                        </div>
                      </Show>
                    )}
                  </ResolveNode>
                )}
              </ResolveNode>
            )}
          </ResolveNode>
        )}
      </ResolveNode>
      {props.children}
    </Card>
  )
}
