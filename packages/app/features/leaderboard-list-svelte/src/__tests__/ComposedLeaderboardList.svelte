<script lang="ts">
  import {
    LeaderboardList,
    LeaderboardListActions,
    LeaderboardListBody,
    LeaderboardListEmptyState,
    LeaderboardListHeader,
    LeaderboardListTitle,
  } from '../index.js'

  let { empty = false }: { empty?: boolean } = $props()
  let showRegion = $state(true)
</script>

{#if empty}
  <LeaderboardList>
    {#snippet title()}Top players{/snippet}
    {#snippet actions()}
      This week
      <button type="button" data-toggle-region onclick={() => (showRegion = !showRegion)}>
        Toggle empty region
      </button>
    {/snippet}
    {#snippet emptyState()}Legacy empty state{/snippet}
    {#if showRegion}
      <LeaderboardListEmptyState className="empty-extra" dataMolId="ranking-empty">
        No ranked players
      </LeaderboardListEmptyState>
    {/if}
  </LeaderboardList>
{:else}
  <LeaderboardList className="list-extra">
    <LeaderboardListHeader className="header-extra" dataMolId="ranking-header">
      <LeaderboardListTitle className="title-extra" dataMolId="ranking-title">
        Leaderboard
      </LeaderboardListTitle>
      <LeaderboardListActions className="actions-extra" dataMolId="ranking-actions">
        This week
      </LeaderboardListActions>
    </LeaderboardListHeader>
    <LeaderboardListBody className="body-extra" dataMolId="ranking-body">Ada</LeaderboardListBody>
  </LeaderboardList>
{/if}
