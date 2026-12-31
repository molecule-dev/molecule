<!--
  Quick Start PackageCard fixture for `quickstart-contract.test.ts`: renders
  `useQuery` loading, error, missing, and loaded states using `isLoading`.
-->
<script lang="ts">
  import { untrack } from 'svelte'

  import { useQuery } from '../../useQuery.js'

  interface PackageDoc {
    name: string
    description: string
  }

  let {
    name,
    fetchPkg,
  }: {
    name: string
    fetchPkg: () => Promise<PackageDoc | null>
  } = $props()

  const query = useQuery<PackageDoc | null>(
    untrack(() => ({
      key: ['package', name],
      fetch: () => fetchPkg(),
    })),
  )
</script>

{#if $query.status === 'error'}
  <p role="alert">Unable to load package.</p>
{:else if $query.isLoading || $query.status === 'idle'}
  <p role="status">Loading...</p>
{:else if !$query.data}
  <p>Package not found.</p>
{:else}
  <article>
    <h1>{$query.data.name}</h1>
    <p>{$query.data.description}</p>
  </article>
{/if}
