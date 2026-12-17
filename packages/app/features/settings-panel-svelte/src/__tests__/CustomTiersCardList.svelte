<!--
  Child component for TiersUpgradeSection `layout="custom"` extensibility tests:
  reads live state and actions from `useTiersUpgrade()` with zero render* props.
-->
<script lang="ts">
  import { useTiersUpgrade } from '../index.js'

  const billing = useTiersUpgrade()
</script>

<div>
  <span data-testid="ctx-plan">{billing.planKey}</span>
  {#each billing.tiers as tier (tier.planKey)}
    <button
      type="button"
      onclick={() =>
        void billing.startCheckout(tier.prices[0]?.stripePriceId ?? '', tier, tier.prices[0])}
    >
      Custom {tier.name}
    </button>
  {/each}
</div>
