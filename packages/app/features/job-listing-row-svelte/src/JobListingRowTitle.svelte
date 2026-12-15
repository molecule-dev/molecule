<!-- Job title heading and the default accessible name of a composed row. -->
<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import JobListingRowRegion from './JobListingRowRegion.svelte'
  import type { JobListingRowTitleProps } from './types.js'

  let { children, className, dataMolId }: JobListingRowTitleProps = $props()
  const cm = $derived(getClassMap())
</script>

<JobListingRowRegion
  tag="h3"
  baseClass={cm.cn(cm.textSize('base'), cm.fontWeight('semibold'))}
  {children}
  {className}
  {dataMolId}
/>
