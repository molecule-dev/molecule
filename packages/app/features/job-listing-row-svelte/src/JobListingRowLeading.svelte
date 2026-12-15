<!-- Leading logo or icon for a job listing. -->
<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import JobListingRowRegion from './JobListingRowRegion.svelte'
  import type { JobListingRowLeadingProps } from './types.js'

  let { children, className, dataMolId }: JobListingRowLeadingProps = $props()
  const cm = $derived(getClassMap())
</script>

<JobListingRowRegion tag="div" baseClass={cm.cn(cm.shrink0)} {children} {className} {dataMolId} />
