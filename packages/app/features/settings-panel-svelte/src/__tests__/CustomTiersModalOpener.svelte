<!--
  Child component for TiersUpgradeSection `layout="custom"` modal test:
  opens the built-in upgrade modal via `useTiersUpgrade().openUpgradeModal()`.
-->
<script lang="ts">
  import { useTiersUpgrade } from '../index.js'

  const { openUpgradeModal } = useTiersUpgrade()
</script>

<button type="button" onclick={openUpgradeModal}>Open plans</button>
