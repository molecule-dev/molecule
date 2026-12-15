<!-- Action controls for a job listing. -->
<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import JobListingRowRegion from './JobListingRowRegion.svelte'
  import type { JobListingRowActionsProps } from './types.js'

  let { children, className, dataMolId }: JobListingRowActionsProps = $props()
  const cm = $derived(getClassMap())
</script>

<JobListingRowRegion
  tag="div"
  baseClass={cm.cn(cm.flex({ align: 'center', gap: 'sm' }), cm.shrink0)}
  aboveOverlay
  {children}
  {className}
  {dataMolId}
/>
