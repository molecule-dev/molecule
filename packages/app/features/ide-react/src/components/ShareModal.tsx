/**
 * `/share` link modal.
 *
 * A centered modal wrapping {@link ShareLinkManager} — the shared public-link UI
 * a host also mounts in its team/access panel, so the modal and that panel never
 * diverge. On open the manager reflects the project's CURRENT link: if one
 * already exists it shows the absolute URL (click-to-copy) plus Revoke and does
 * NOT offer to create another; otherwise it offers create at the roles the host
 * grants.
 *
 * **Only the roles the HOST actually grants are offered**, via `roles`, which
 * defaults to `[viewer]` — a link anyone can open is an unauthenticated
 * credential, so write access through one is something a host has to opt into
 * rather than something this modal offers by default.
 *
 * A host can add its own sections below the links (`children`) — e.g. what a
 * link exposes beyond the app — and can hide the links section (`showLinks`)
 * for a caller who may open the dialog but not see the links.
 *
 * Styling uses `getClassMap()` (`cm.*`); the only inline styles are layout the
 * ClassMap can't express. All user-facing text goes through `t()`.
 *
 * @module
 */

import { type JSX, type ReactNode, useRef } from 'react'

import type { ShareLinkResult, ShareRole } from '@molecule/app-ide-panel-logic'
import { DEFAULT_SHARE_ROLE } from '@molecule/app-ide-panel-logic'
import { shareSubheading } from '@molecule/app-ide-panel-logic'
import { useTranslation } from '@molecule/app-react'
import { getClassMap } from '@molecule/app-ui'
import { Modal } from '@molecule/app-ui-react'

import { ShareLinkManager } from './ShareLinkManager.js'

/**
 * The share-link modal opened by `/share`, `/share <role>`, and the header
 * share button.
 *
 * @param props - Component props.
 * @returns The rendered share modal.
 */
export function ShareModal({
  className,
  projectId,
  initialRole = DEFAULT_SHARE_ROLE,
  roles = [DEFAULT_SHARE_ROLE],
  canManage = true,
  canCreate = canManage,
  canRevoke = canManage,
  showLinks = true,
  refreshSignal,
  children,
  onClose,
  onCreated,
}: {
  className?: string
  projectId: string
  initialRole?: ShareRole
  /**
   * The roles this host's backend actually grants through a public link, in the
   * order to offer them. Defaults to `[viewer]`; pass more only when the
   * backend really honours them.
   */
  roles?: readonly ShareRole[]
  /**
   * Whether the CALLER may manage share links at all, forwarded to
   * {@link ShareLinkManager}. Pass the caller's real capability (e.g. admin+
   * where the host's backend gates minting at admin) — offering a Create/Revoke
   * the backend will 403 is worse than not offering it. Defaults `true` for
   * back-compat with hosts that gate the modal itself.
   */
  canManage?: boolean
  /** Whether the caller may CREATE a link. Defaults to `canManage`. */
  canCreate?: boolean
  /** Whether the caller may REVOKE a link. Defaults to `canManage`. */
  canRevoke?: boolean
  /**
   * Whether to render the public-link section. Defaults to `true`; pass `false`
   * when the caller may not even LIST links (the host gates the list above
   * them) but the dialog still has host `children` to show.
   */
  showLinks?: boolean
  /** Changing this value re-fetches the link list (e.g. another client changed it). */
  refreshSignal?: number
  /** Host sections rendered below the links, inside the dialog. */
  children?: ReactNode
  onClose: () => void
  onCreated?: (result: ShareLinkResult) => void
}): JSX.Element {
  const cm = getClassMap()
  const { t } = useTranslation()

  const done = useRef<HTMLButtonElement>(null)
  const offeredRoles = roles.length ? roles : [DEFAULT_SHARE_ROLE]

  return (
    <Modal
      open
      onClose={onClose}
      size="lg"
      title={t('ide.chat.share.heading', undefined, { defaultValue: 'Share project' })}
      initialFocus={done}
      className={cm.cn(cm.textSize('sm'), className)}
      data-mol-id="share-modal"
    >
      {showLinks && (
        <section
          style={{
            border: '1px solid var(--color-border)',
            borderRadius: 3,
            overflow: 'hidden',
            background: 'var(--mol-section-bg, transparent)',
          }}
        >
          <div
            style={{
              padding: '8px 14px',
              background: 'var(--mol-section-header-bg, var(--color-surface))',
              borderBottom: '1px solid var(--color-border)',
              fontWeight: 600,
              fontSize: 14,
            }}
          >
            {t('ide.chat.share.linkLabel', undefined, { defaultValue: 'Public link' })}
          </div>
          <div style={{ padding: '12px 14px', display: 'flex', flexDirection: 'column', gap: 10 }}>
            <div className={cm.textMuted} style={{ lineHeight: 1.45 }}>
              {offeredRoles.length > 1
                ? t('ide.chat.share.subheading', undefined, {
                    defaultValue:
                      'Create a public link. Anyone with the link gets the role you choose — a viewer link is read-only.',
                  })
                : shareSubheading(t, offeredRoles[0])}
            </div>

            <ShareLinkManager
              projectId={projectId}
              roles={offeredRoles}
              initialRole={initialRole}
              canManage={canManage}
              canCreate={canCreate}
              canRevoke={canRevoke}
              onCreated={onCreated}
              refreshSignal={refreshSignal}
            />
          </div>
        </section>
      )}

      {children}

      <div
        style={{
          display: 'flex',
          justifyContent: 'flex-end',
          gap: 8,
          marginTop: 16,
          paddingTop: 12,
          borderTop: '1px solid var(--color-border)',
        }}
      >
        <button
          type="button"
          data-mol-id="share-close"
          ref={done}
          onClick={onClose}
          className={cm.cn(cm.button({ variant: 'ghost', size: 'sm' }), cm.touchTargetCompact)}
        >
          {t('common.done', undefined, { defaultValue: 'Done' })}
        </button>
      </div>
    </Modal>
  )
}
