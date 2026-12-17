<!--
  Host mounting `<TiersUpgradeSection>` with `<CustomTiersCardList>` as children.
-->
<script lang="ts">
  import { TiersUpgradeSection } from '../index.js'
  import type { TiersUpgradeSectionProps } from '../types.js'
  import CustomTiersCardList from './CustomTiersCardList.svelte'

  const props: TiersUpgradeSectionProps = $props()
</script>

<TiersUpgradeSection {...props}>
  <CustomTiersCardList />
</TiersUpgradeSection>
