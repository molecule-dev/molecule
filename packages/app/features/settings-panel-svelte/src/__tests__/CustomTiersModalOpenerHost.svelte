<!--
  Host mounting `<TiersUpgradeSection>` with `<CustomTiersModalOpener>` as children.
-->
<script lang="ts">
  import { TiersUpgradeSection } from '../index.js'
  import type { TiersUpgradeSectionProps } from '../types.js'
  import CustomTiersModalOpener from './CustomTiersModalOpener.svelte'

  const props: TiersUpgradeSectionProps = $props()
</script>

<TiersUpgradeSection {...props}>
  <CustomTiersModalOpener />
</TiersUpgradeSection>
