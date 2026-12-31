<!--
  Quick Start PostList fixture for `quickstart-contract.test.ts`: drives
  `useListQuery` with `ListQueryInputs` and renders loading, idle, or row states.
-->
<script lang="ts">
  import { untrack } from 'svelte'

  import {
    type ListQueryInputs,
    type ListQueryRoute,
    type ListQuerySource,
    useListQuery,
  } from '../../list-query.js'

  interface Post {
    id: string
    title: string
  }

  let {
    route,
    viewer,
    fetchPosts,
  }: {
    route: ListQueryRoute<'tag'>
    viewer: ListQuerySource<string | null>
    fetchPosts: (viewer: string, tag: string | undefined) => Promise<Post[]>
  } = $props()

  const inputs: ListQueryInputs<{ viewer: string | null }> = untrack(() => ({ viewer }))
  const query = useListQuery(
    untrack(() => route),
    inputs,
    ({ viewer: v }, list) => ({
      key: ['posts', v, list.filters.tag, list.pageSize, list.offset],
      principal: v,
      keepPreviousData: true,
      fetch: () => fetchPosts(v, list.filters.tag),
    }),
  )
</script>

{#if $query.isLoading}
  <p role="status">Loading...</p>
{:else if $query.status === 'idle'}
  <p data-idle="true">Idle</p>
{:else}
  <ul>
    {#each $query.data ?? [] as post (post.id)}
      <li>{post.title}</li>
    {/each}
  </ul>
{/if}
