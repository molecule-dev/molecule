<!--
  AccountSection: account fields over the shared profile lifecycle.
  Background validation uses the auth client's configured route, mapping and
  session ownership guards. `UserProfile.email` is optional (phone/handle
  accounts have none), so email is validated only when non-empty and a blank
  email is never sent: clearing the field leaves the stored address untouched,
  and a name-only account can still save its name.

  Pass `fields` to configure custom profile inputs (such as first/last name or
  a backup email marked `sensitive: true` for re-authentication) without
  reimplementing the section wrapper or save/re-auth flow.
-->
<script lang="ts">
  import CustomAccountFieldsSection from './CustomAccountFieldsSection.svelte'
  import DefaultAccountSection from './DefaultAccountSection.svelte'
  import type { AccountSectionProps } from './types.js'

  const {
    showName = true,
    showEmail = true,
    fields,
    initialValues,
    saveMode,
    onSave,
    onReauth,
    reauthTwoFactor,
    dataMolId,
    children,
    className,
    variant,
    collapsible,
    defaultOpen,
    open,
    onOpenChange,
    summary,
  }: AccountSectionProps = $props()
</script>

{#if fields && fields.length > 0}
  <CustomAccountFieldsSection
    {fields}
    {initialValues}
    {saveMode}
    {onSave}
    {onReauth}
    {reauthTwoFactor}
    {dataMolId}
    {className}
    {variant}
    {collapsible}
    {defaultOpen}
    {open}
    {onOpenChange}
    {summary}
    {children}
  />
{:else}
  <DefaultAccountSection
    {showName}
    {showEmail}
    {dataMolId}
    {className}
    {variant}
    {collapsible}
    {defaultOpen}
    {open}
    {onOpenChange}
    {summary}
    {children}
  />
{/if}
