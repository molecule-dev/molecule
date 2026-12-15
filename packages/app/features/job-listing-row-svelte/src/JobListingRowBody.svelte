<!-- Vertical content stack for a job listing. -->
<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import JobListingRowRegion from './JobListingRowRegion.svelte'
  import type { JobListingRowBodyProps } from './types.js'

  let { children, className, dataMolId }: JobListingRowBodyProps = $props()
  const cm = $derived(getClassMap())
</script>

<JobListingRowRegion
  tag="div"
  baseClass={cm.cn(cm.flex1, cm.stack(1))}
  {children}
  {className}
  {dataMolId}
/>
