<!-- Location for a job listing. -->
<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import JobListingRowRegion from './JobListingRowRegion.svelte'
  import type { JobListingRowLocationProps } from './types.js'

  let { children, className, dataMolId }: JobListingRowLocationProps = $props()
  const cm = $derived(getClassMap())
</script>

<JobListingRowRegion
  tag="span"
  baseClass={cm.cn(cm.textSize('xs'))}
  prefix="📍 "
  {children}
  {className}
  {dataMolId}
/>
