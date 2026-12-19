<script lang="ts">
  import { type ComponentProps, untrack } from 'svelte'
  import type { Readable } from 'svelte/store'

  import { type MoleculeConfig, setMoleculeContext } from '@molecule/app-svelte'

  import LegalModal from '../LegalModal.svelte'
  import type { LegalDocumentKey } from '../types.js'

  let {
    config,
    documentStore,
    props,
  }: {
    config: MoleculeConfig
    documentStore?: Readable<LegalDocumentKey | null>
    props: ComponentProps<typeof LegalModal>
  } = $props()

  setMoleculeContext(untrack(() => config))
</script>

{#if documentStore}
  <LegalModal {...props} document={$documentStore} />
{:else}
  <LegalModal {...props} />
{/if}
