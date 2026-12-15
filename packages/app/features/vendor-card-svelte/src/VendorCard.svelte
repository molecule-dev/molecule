<!--
  VendorCard: the Svelte counterpart of `@molecule/app-vendor-card-react`'s
  `VendorCard` — Avatar/logo + name + tagline + rating/review count +
  member-since + badges + actions row, on the shared Card. Same props (React
  names), same DOM for the same input; string-or-snippet props carry the
  React text slots.
-->
<script lang="ts">
  import { ContentOrElse, PresentWhileContent } from '@molecule/app-svelte'
  import { getClassMap } from '@molecule/app-ui'
  import { Avatar, Card } from '@molecule/app-ui-svelte'

  import type { VendorCardProps } from './types.js'

  let {
    children,
    name,
    logoSrc,
    description,
    rating,
    reviewCount,
    memberSince,
    badges,
    actions,
    onClick,
    className,
  }: VendorCardProps = $props()

  const cm = $derived(getClassMap())
  const displayName = $derived(typeof name === 'string' ? name : 'Vendor')

  let childrenPresent = $state<boolean>()
  let namePresent = $state<boolean>()
  let descriptionPresent = $state<boolean>()
  // React's `memberSince && <span>· {memberSince}</span>`: a memberSince snippet that renders
  // nothing is absent, so the whole row — the leading "·" included — goes. `ContentOrElse` reads what
  // the snippet renders; `PresentWhileContent` takes the span out.
  let memberSinceRenders = $state<boolean>()
  let badgesPresent = $state<boolean>()
  let actionsPresent = $state<boolean>()

  const hasField = (value: VendorCardProps['name'], present?: boolean): boolean =>
    typeof value === 'function' ? present !== false : value != null && value !== ''

  const memberSincePresent = $derived(Boolean(memberSince) && memberSinceRenders !== false)
  const hasChildren = $derived(hasField(children, childrenPresent))
  const hasLegacy = $derived(
    hasField(name, namePresent) ||
      hasField(description, descriptionPresent) ||
      logoSrc !== undefined ||
      rating !== undefined ||
      reviewCount !== undefined ||
      hasField(memberSince, memberSinceRenders) ||
      hasField(badges, badgesPresent) ||
      hasField(actions, actionsPresent),
  )
  const showLegacy = $derived(!hasChildren || hasLegacy)
  const mountLegacy = $derived(
    !hasChildren ||
      name != null ||
      description != null ||
      logoSrc !== undefined ||
      rating !== undefined ||
      reviewCount !== undefined ||
      memberSince != null ||
      badges != null ||
      actions != null,
  )
</script>

<Card {className} {onClick}>
  {#if mountLegacy}
    <PresentWhileContent present={showLegacy} class={cm.flex({ align: 'start', gap: 'md' })}>
      <Avatar src={logoSrc} alt={displayName} name={displayName} size="lg" />
      <div class={cm.cn(cm.flex1, cm.stack(2))}>
        <header>
          <h3 class={cm.cn(cm.textSize('lg'), cm.fontWeight('bold'))}>
            {#if typeof name === 'function'}<ContentOrElse bind:present={namePresent}
                >{@render name?.()}</ContentOrElse
              >{:else}{name}{/if}
          </h3>
          <!-- React's `{description && …}`: a description that renders nothing renders nothing. -->
          {#if description}
            <PresentWhileContent tag="p" class={cm.textSize('sm')}>
              {#if typeof description === 'function'}<ContentOrElse
                  bind:present={descriptionPresent}>{@render description?.()}</ContentOrElse
                >{:else}{description}{/if}
            </PresentWhileContent>
          {/if}
        </header>
        <div class={cm.flex({ align: 'center', gap: 'sm', wrap: 'wrap' })}>
          <!-- React's `rating !== undefined`: a zero rating still renders. -->
          {#if rating !== undefined}
            <span class={cm.cn(cm.flex({ align: 'center', gap: 'xs' }), cm.textSize('sm'))}>
              <span aria-hidden="true">★</span>
              <span class={cm.fontWeight('semibold')}>{rating.toFixed(1)}</span>
              {#if reviewCount !== undefined}
                <span>{`(${reviewCount})`}</span>
              {/if}
            </span>
          {/if}
          {#if memberSince}
            <PresentWhileContent tag="span" class={cm.textSize('xs')} present={memberSincePresent}
              >· <ContentOrElse bind:present={memberSinceRenders}
                >{#if typeof memberSince === 'function'}{@render memberSince?.()}{:else}{memberSince}{/if}</ContentOrElse
              ></PresentWhileContent
            >
          {/if}
          {#if typeof badges === 'function'}<ContentOrElse bind:present={badgesPresent}
              >{@render badges?.()}</ContentOrElse
            >{:else}{badges}{/if}
        </div>
        <!-- React's `{actions && …}`: an actions row that renders nothing renders nothing. -->
        {#if actions}
          <PresentWhileContent class={cm.flex({ align: 'center', gap: 'sm' })}>
            {#if typeof actions === 'function'}<ContentOrElse bind:present={actionsPresent}
                >{@render actions?.()}</ContentOrElse
              >{:else}{actions}{/if}
          </PresentWhileContent>
        {/if}
      </div>
    </PresentWhileContent>
  {/if}
  {#if typeof children === 'function'}<ContentOrElse bind:present={childrenPresent}
      >{@render children?.()}</ContentOrElse
    >{:else if children !== undefined && children !== null}{children}{/if}
</Card>
