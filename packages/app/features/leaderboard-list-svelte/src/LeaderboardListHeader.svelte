<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { LeaderboardListHeaderProps } from './types.js'

  let { children, className, dataMolId }: LeaderboardListHeaderProps = $props()
  const cm = $derived(getClassMap())
</script>

<header
  class={cm.cn(cm.flex({ align: 'center', justify: 'between', gap: 'sm' }), className)}
  data-mol-id={dataMolId}
>
  {@render children?.()}
</header>
