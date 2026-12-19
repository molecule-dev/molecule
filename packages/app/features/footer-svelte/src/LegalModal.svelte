<!--
  LegalModal: reusable in-place legal document modal for Privacy Policy and
  Terms of Service — the Svelte counterpart of `@molecule/app-footer-react`'s
  `LegalModal`. Lazily invokes `loadContent` (when supplied) before opening,
  renders `content.privacyPolicy` / `content.termsOfService` from the bonded
  i18n catalog with an HTML-escaped `appName` and an honest
  `footer.legalNotConfigured` fallback, and intercepts same-site `/privacy` /
  `/terms` cross-links to switch documents in-place with scroll reset.
-->
<script lang="ts">
  import { useTranslation } from '@molecule/app-svelte'
  import { getClassMap } from '@molecule/app-ui'
  import { Modal } from '@molecule/app-ui-svelte'

  import {
    escapeHtml,
    type LegalHtmlNode,
    parseLegalHtml,
    resolveLegalDocumentLink,
    VOID_HTML_TAGS,
  } from './html.js'
  import type { LegalDocumentKey, LegalModalProps } from './types.js'

  let {
    document: docProp,
    onClose,
    appName,
    siteHref,
    onDocumentChange,
    loadContent,
    title,
    size = 'lg',
    className,
    children,
  }: LegalModalProps = $props()

  const cm = $derived(getClassMap())
  const { t } = useTranslation()

  let loadedDoc = $state<LegalDocumentKey | null>(null)
  let bodyEl = $state<HTMLDivElement | null>(null)

  $effect(() => {
    const targetDoc = docProp
    const loader = loadContent
    if (!targetDoc) {
      loadedDoc = null
      return
    }
    if (!loader) return
    let cancelled = false
    Promise.resolve(loader(targetDoc)).finally(() => {
      if (!cancelled) loadedDoc = targetDoc
    })
    return () => {
      cancelled = true
    }
  })

  // Keep the previously loaded document displayed while switching so the modal
  // transitions smoothly in-place without flashing closed.
  const displayedDoc = $derived(docProp === null ? null : loadContent ? loadedDoc : docProp)
  const isOpen = $derived(displayedDoc !== null)
  const resolvedTitle = $derived(
    title ??
      (displayedDoc === 'termsOfService'
        ? t('footer.termsOfService', {}, { defaultValue: 'Terms of Service' })
        : t('footer.privacyPolicy', {}, { defaultValue: 'Privacy Policy' })),
  )
  const legalNotConfigured = $derived(
    t(
      'footer.legalNotConfigured',
      {},
      {
        defaultValue: 'This content has not been configured yet. The app owner must provide it.',
      },
    ),
  )
  const contentKey = $derived(
    displayedDoc === 'termsOfService' ? 'content.termsOfService' : 'content.privacyPolicy',
  )
  const legalHtml = $derived(
    isOpen ? t(contentKey, { appName: escapeHtml(appName) }, { defaultValue: '' }) : '',
  )
  const legalNodes = $derived(isOpen ? parseLegalHtml(legalHtml) : [])
  const hasContent = $derived(legalHtml.trim().length > 0)

  const handleBodyClick = (event: MouseEvent): void => {
    if (!onDocumentChange) return
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) {
      return
    }
    const target = event.target as { closest?: (selector: string) => unknown } | null
    const anchor = target?.closest?.('a[href]') as {
      getAttribute?: (name: string) => string | null
      closest?: (selector: string) => unknown
    } | null
    const href = anchor?.getAttribute?.('href')
    if (!href) return
    const nextDoc = resolveLegalDocumentLink(href, siteHref)
    if (!nextDoc) return
    event.preventDefault()
    const dialog = anchor?.closest?.('[role="dialog"]') as {
      querySelectorAll?: (selector: string) => Iterable<{ scrollTop: number }>
      scrollTop?: number
    } | null
    if (dialog) {
      if (typeof dialog.scrollTop === 'number') dialog.scrollTop = 0
      if (dialog.querySelectorAll) {
        for (const el of dialog.querySelectorAll('*')) {
          if (el.scrollTop > 0) el.scrollTop = 0
        }
      }
    }
    onDocumentChange(nextDoc)
  }

  $effect(() => {
    const el = bodyEl
    if (!el || !onDocumentChange) return
    el.addEventListener('click', handleBodyClick)
    return () => el.removeEventListener('click', handleBodyClick)
  })
</script>

{#snippet renderLegalNodes(nodes: LegalHtmlNode[])}
  {#each nodes as node, i (i)}
    {#if node.kind === 'text'}
      {node.text}
    {:else if VOID_HTML_TAGS.has(node.tag)}
      <svelte:element this={node.tag} {...node.attrs} />
    {:else if node.children.length === 1 && node.children[0]?.kind === 'text'}
      <svelte:element this={node.tag} {...node.attrs}>{node.children[0].text}</svelte:element>
    {:else}
      <svelte:element this={node.tag} {...node.attrs}
        >{@render renderLegalNodes(node.children)}</svelte:element
      >
    {/if}
  {/each}
{/snippet}

<Modal open={isOpen} {onClose} title={resolvedTitle} {size} {className}>
  {#if hasContent}
    <div bind:this={bodyEl} class={cm.prose}>{@render renderLegalNodes(legalNodes)}</div>
  {:else}
    <p class={cm.prose}>{legalNotConfigured}</p>
  {/if}
  {#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null}{children}{/if}
</Modal>
