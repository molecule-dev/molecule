<!--
  2-arg (err, retry) error snippet fixture bound to the exact query.
-->
<script lang="ts">
  import { untrack } from 'svelte'

  import QueryContent from '../../QueryContent.svelte'
  import { useQuery } from '../../useQuery.js'

  type Order = { id: string; total: number }
  type Stats = { open: number }

  let {
    fetchOrders,
    fetchStats,
  }: {
    fetchOrders: () => Promise<Order[]>
    fetchStats: () => Promise<Stats>
  } = $props()

  const orders = useQuery<Order[]>(
    untrack(() => ({ key: ['orders', 'two-arg'], fetch: fetchOrders })),
  )
  const stats = useQuery<Stats>(untrack(() => ({ key: ['stats', 'two-arg'], fetch: fetchStats })))
</script>

<section>
  <QueryContent query={stats}>
    {#snippet children(s)}
      <p data-stats="true">Open {s.open}</p>
    {/snippet}
  </QueryContent>

  <QueryContent query={orders}>
    {#snippet pending()}
      <p role="status">Loading orders...</p>
    {/snippet}
    {#snippet error(err, retry)}
      <div role="alert" data-banner="error">
        <p data-error-message="true">{err.message}</p>
        {#if retry}
          <button type="button" data-retry-button="true" onclick={() => void retry()}>Retry</button>
        {/if}
      </div>
    {/snippet}
    {#snippet children(rows)}
      <ul data-orders="true">
        {#each rows as row (row.id)}
          <li>{row.id}:{row.total}</li>
        {/each}
      </ul>
    {/snippet}
  </QueryContent>
</section>
