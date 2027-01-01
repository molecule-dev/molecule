<!--
  Portable 1-arg error snippet fixture using $query.refetch.
-->
<script lang="ts">
  import { untrack } from 'svelte'

  import QueryContent from '../../QueryContent.svelte'
  import { useQuery } from '../../useQuery.js'

  type Item = { id: string; label: string }

  let { fetchItems }: { fetchItems: () => Promise<Item[]> } = $props()

  const query = useQuery<Item[]>(
    untrack(() => ({ key: ['inventory', 'portable'], fetch: fetchItems })),
  )
</script>

<QueryContent {query}>
  {#snippet pending()}
    <p role="status">Loading...</p>
  {/snippet}
  {#snippet error(err)}
    <div role="alert" data-banner="error">
      <p data-error-message="true">{err.message}</p>
      <button type="button" data-retry-button="true" onclick={() => void $query.refetch()}>
        Retry
      </button>
    </div>
  {/snippet}
  {#snippet children(items)}
    <ul data-loaded="true">
      {#each items as item (item.id)}
        <li>{item.label}</li>
      {/each}
    </ul>
  {/snippet}
</QueryContent>
