<!--
  Warehouse dashboard fixture for QueryContent retry binding and branch isolation.
-->
<script lang="ts">
  import { untrack } from 'svelte'

  import QueryContent from '../../QueryContent.svelte'
  import { useQuery } from '../../useQuery.js'

  type Shipment = { id: string; sku: string }
  type Summary = { openCount: number }

  let {
    fetchShipments,
    fetchSummary,
    captureRefetch,
  }: {
    fetchShipments: () => Promise<Shipment[]>
    fetchSummary: () => Promise<Summary>
    captureRefetch?: (refetch: () => Promise<unknown>) => void
  } = $props()

  const shipmentsQuery = useQuery<Shipment[]>(
    untrack(() => ({ key: ['shipments'], fetch: fetchShipments })),
  )
  const summaryQuery = useQuery<Summary>(
    untrack(() => ({ key: ['warehouse-summary'], fetch: fetchSummary })),
  )

  $effect(() => {
    captureRefetch?.(() => $shipmentsQuery.refetch())
  })
</script>

{#snippet emptyShipments()}
  <p data-empty="shipments">No shipments scheduled.</p>
{/snippet}

<main>
  <QueryContent query={summaryQuery}>
    {#snippet pending()}
      <p role="status">Loading summary...</p>
    {/snippet}
    {#snippet error(err, retry)}
      <div role="alert" data-section="summary">
        {err.message}
        <button type="button" onclick={() => void retry?.()}>Retry summary</button>
      </div>
    {/snippet}
    {#snippet children(summary)}
      <p data-summary="true">Open: {summary.openCount}</p>
    {/snippet}
  </QueryContent>

  <QueryContent
    query={shipmentsQuery}
    empty={{ when: (rows) => rows.length === 0, render: emptyShipments }}
  >
    {#snippet pending()}
      <p role="status" data-pending="shipments">Loading shipments...</p>
    {/snippet}
    {#snippet error(err, retry)}
      <div role="alert" data-section="shipments">
        <span>{err.message}</span>
        <button type="button" data-retry="shipments" onclick={() => void retry?.()}>
          Retry shipments
        </button>
      </div>
    {/snippet}
    {#snippet children(rows)}
      <ul data-list="shipments">
        {#each rows as row (row.id)}
          <li class="shipment-row">{row.sku}</li>
        {/each}
      </ul>
    {/snippet}
  </QueryContent>
</main>
