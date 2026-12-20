<!--
  AppearanceSection: the dark-mode toggle wired to the theme bond. Apps that
  expose other appearance knobs (font size, density, etc.) can either add
  more sub-components to this package or render their own section in line
  with this one via children.
-->
<script lang="ts">
  import { useTheme, useTranslation } from '@molecule/app-svelte'
  import { getClassMap } from '@molecule/app-ui'
  import { Flex, Switch } from '@molecule/app-ui-svelte'

  import SettingsSection from './SettingsSection.svelte'
  import type { AppearanceSectionProps } from './types.js'

  const {
    dataMolId,
    children,
    className,
    variant,
    collapsible,
    defaultOpen,
    open,
    onOpenChange,
    summary,
  }: AppearanceSectionProps = $props()
  const cm = $derived(getClassMap())
  const { t } = useTranslation()
  const { mode, toggleTheme } = useTheme()
  const autoSummary = $derived(
    summary ??
      ($mode === 'dark'
        ? t('settings.darkMode', undefined, { defaultValue: 'Dark mode' })
        : t('status.off', undefined, { defaultValue: 'Off' })),
  )
</script>

<SettingsSection
  title={t('settings.appearance', undefined, { defaultValue: 'Appearance' })}
  {className}
  {dataMolId}
  {variant}
  {collapsible}
  {defaultOpen}
  {open}
  {onOpenChange}
  summary={autoSummary}
>
  <Flex align="center" justify="between">
    <span class={cm.textSize('sm')}>
      {t('settings.darkMode', undefined, { defaultValue: 'Dark mode' })}
    </span>
    <Switch
      id="settings-theme-toggle"
      aria-label={t('theme.toggle', undefined, { defaultValue: 'Toggle theme' })}
      checked={$mode === 'dark'}
      onChange={() => toggleTheme()}
      size="sm"
    />
  </Flex>
  {#if typeof children === 'function'}
    {@render children?.()}
  {:else if children !== undefined && children !== null}
    {children}
  {/if}
</SettingsSection>
