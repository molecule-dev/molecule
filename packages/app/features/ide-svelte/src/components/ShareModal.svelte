<!--
  ShareModal: the Svelte counterpart of `@molecule/app-ide-react`'s
  `ShareModal` (see that file for the design notes) — the `/share` (and
  `/share <role>`) link modal. Same props (React names), same DOM for the same
  input, same callbacks and service calls.

  A centered modal wrapping `ShareLinkManager` — the shared public-link UI a
  host also mounts in its team/access panel, so the modal and that panel never
  diverge. On open the manager reflects the project's CURRENT link: an existing
  one shows its absolute URL (click-to-copy) plus Revoke and no Create;
  otherwise it offers create at the roles the host grants. **Only the roles the
  HOST actually grants are offered**, defaulting to `[viewer]` — a link anyone
  can open is an unauthenticated credential. A host can add its own sections
  below the links (`children`) and can hide the links section (`showLinks`).
  Escape, a click on the backdrop itself and the Done button all close the
  dialog; a click INSIDE it never does.

  Styling uses `getClassMap()` (`cm.*`); the only inline styles are layout the
  ClassMap can't express. All user-facing text goes through `t()`.
-->
<script module lang="ts">
  import type * as types from '../types.js'

  /** Props for {@link ShareModal}. */
  export type ShareModalProps = types.ShareModalProps
  let done = $state<HTMLButtonElement | null>(null)
  const doneTarget: OverlayTarget = {
    get current() {
      return done
    },
  }
</script>

<script lang="ts">
  import { DEFAULT_SHARE_ROLE, shareSubheading } from '@molecule/app-ide-panel-logic'
  import { useTranslation } from '@molecule/app-svelte'
  import { getClassMap, type OverlayTarget } from '@molecule/app-ui'
  import { Modal } from '@molecule/app-ui-svelte'

  import ShareLinkManager from './ShareLinkManager.svelte'

  let {
    projectId,
    initialRole,
    roles,
    canManage,
    canCreate,
    canRevoke,
    showLinks,
    refreshSignal,
    children,
    className,
    onClose,
    onCreated,
  }: ShareModalProps = $props()

  const { t } = useTranslation()
  const cm = $derived(getClassMap())

  // React's destructuring defaults: `roles = [viewer]`, `canCreate = canManage`,
  // `canRevoke = canManage`, passed through explicitly.
  const offeredRoles = $derived(roles && roles.length ? roles : [DEFAULT_SHARE_ROLE])
  const createAllowed = $derived(canCreate ?? canManage ?? true)
  const revokeAllowed = $derived(canRevoke ?? canManage ?? true)
  const linksShown = $derived(showLinks !== false)
</script>

<Modal
  open
  {onClose}
  size="lg"
  title={t('ide.chat.share.heading', undefined, { defaultValue: 'Share project' })}
  initialFocus={doneTarget}
  className={cm.cn(cm.textSize('sm'), className)}
  data-mol-id="share-modal"
>
  {#if linksShown}
    <section
      style="border: 1px solid var(--color-border); border-radius: 3px; overflow: hidden; background: var(--mol-section-bg, transparent)"
    >
      <div
        style="padding: 8px 14px; border-bottom: 1px solid var(--color-border); font-weight: 600; font-size: 14px"
        style:background="var(--mol-section-header-bg, var(--color-surface))"
      >
        {t('ide.chat.share.linkLabel', undefined, { defaultValue: 'Public link' })}
      </div>
      <div style="padding: 12px 14px; display: flex; flex-direction: column; gap: 10px">
        <div class={cm.textMuted} style="line-height: 1.45">
          {offeredRoles.length > 1
            ? t('ide.chat.share.subheading', undefined, {
                defaultValue:
                  'Create a public link. Anyone with the link gets the role you choose — a viewer link is read-only.',
              })
            : shareSubheading(t, offeredRoles[0]!)}
        </div>

        <ShareLinkManager
          {projectId}
          roles={offeredRoles}
          {initialRole}
          {canManage}
          canCreate={createAllowed}
          canRevoke={revokeAllowed}
          {onCreated}
          {refreshSignal}
        />
      </div>
    </section>
  {/if}

  {#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null}{children}{/if}

  <div
    style="display: flex; justify-content: flex-end; gap: 8px; margin-top: 16px; padding-top: 12px; border-top: 1px solid var(--color-border)"
  >
    <button
      type="button"
      data-mol-id="share-close"
      bind:this={done}
      onclick={onClose}
      class={cm.cn(cm.button({ variant: 'ghost', size: 'sm' }), cm.touchTargetCompact)}
    >
      {t('common.done', undefined, { defaultValue: 'Done' })}
    </button>
  </div>
</Modal>
